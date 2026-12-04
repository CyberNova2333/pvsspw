"""Verify native Edge tab discards against the game menus, save bytes and chapter artwork."""
import argparse
import hashlib
import json
from importlib import import_module
from pathlib import Path

handoff = import_module('summarize-save-handoff')
read, require, state = handoff.read, handoff.require, handoff.state
ROOT = Path(__file__).resolve().parents[1]
GROUPS = {'gl': 'webgl2', 'gpu': 'compatibility', 'touch-gl': 'webgl2', 'touch-gpu': 'compatibility'}


def lifecycle(trace, playing):
    before, after = trace['before'], trace['after']
    old, parked = trace['tab']['before'], trace['tab']['parked']
    initial, discarded = trace['initial'], trace['discarded']
    require(before['playing'] == playing and not before['wasDiscarded'] and not after['playing'] and after['canStart'], 'game state')
    require(after['wasDiscarded'] and after['timeOrigin'] > before['timeOrigin'] and before['marker'] == after['marker']
            and before['marker'] and before['url'] == after['url'] == parked['url'], 'discarded document identity')
    require(not old['active'] and not old['discarded'] and not parked['active'] and parked['discarded']
            and parked['status'] == 'unloaded' and all(old[k] == parked[k] for k in ('index', 'windowId', 'url')), 'tab identity')
    require(initial['visibility'] == discarded['visibility'] == 'hidden' and initial['loading'] == 'loaded'
            and discarded['loading'] == 'unloaded' and discarded['lifecycle'].startswith('discarded')
            and discarded['discardCount'] == initial['discardCount'] + 1, 'browser discard counter')
    return {'documentOrigins': [before['timeOrigin'], after['timeOrigin']], 'tabSessionMarkerRetained': True,
            'tabPositionRetained': True, 'discardCount': [initial['discardCount'], discarded['discardCount']],
            'browserState': discarded['lifecycle'], 'wasDiscarded': after['wasDiscarded'], 'returnedToWorkbench': True,
            'status': after['status']}


def touch_contacts(folder, doc_origins):
    counts = []
    for name, origin in zip(('source', 'restored'), doc_origins):
        doc = read(folder, name + '-contacts')
        require(doc['originTime'] == origin and doc['points'] > 0 and doc['viewport'] == [844, 390], 'touch viewport')
        events = doc['events']
        require(events and len(events) % 2 == 0, 'missing touch input')
        for down, up in zip(events[::2], events[1::2]):
            require((down['type'], up['type']) == ('pointerdown', 'pointerup') and up['at'] > down['at']
                    and down['control'] == up['control'] and all(e['pointer'] == 'touch' and e['trusted'] for e in (down, up)), 'touch contact')
        counts.append(len(events) // 2)
    for name in ('source-slot', 'new-slot', 'restored-slot'):
        step = read(folder, name + '-focus')
        menu = read(folder, name)
        offered = [str(s['id']) for s in menu['slots']]
        path = [step['start'], *step['steps']]
        require(path[-1] == step['selected'] == menu['selected'] and all(abs(offered.index(a) - offered.index(b)) == 1
                for a, b in zip(path, path[1:])), 'touch slot selection')
    return counts


def collect_trial(folder, name, candidate, expected, references):
    setup = read(folder, 'setup')
    backend = GROUPS[name]
    require(setup['browser'] == expected['browser'] and setup['glRenderer'] == expected['gpu']
            and setup['adapter']['mode'] == backend and not setup['adapter']['software']
            and setup['title'] == expected['titleId'] and setup['sampleSha256'] == expected['sampleSha256']
            and setup['overlayHash'] == expected['overlaySha256'] and setup['source']['testBuild']
            and setup['wasm']['sha256'] == expected['threadedWasmSha256']
            and setup['source']['coreRevision'] == expected['coreRevisions']['candidate'], 'different player, hardware or inputs')
    require(not read(folder, 'session')['errors'], 'recorded game or network error')
    for boot in (setup['live'], read(folder, 'recovered-boot')):
        knobs = boot['knobs']
        require(knobs['VITASLOP_SMP_WORKERS'] == '3' and knobs['VITASLOP_GPU_BUDGET'] == '1' and not boot['hidden']
                and boot['audio'] == 'running' and not boot['playback']['fault'] and boot['size'] == setup['live']['size']
                and boot['adapter'] == setup['live']['adapter'], 'game did not restart on the same backend')
    trace = read(folder, 'lifecycle')
    proof = lifecycle(trace, True)
    hint = '浏览器已回收后台游戏页'
    if candidate:
        require(hint in trace['after']['status'] and trace['after']['status'] in trace['after']['home']
                and expected['titleId'] in trace['after']['home'], 'missing player recovery instructions')
    else:
        require(trace['after']['status'] == '启动环境已就绪', 'unexpected baseline status')
    first, last = proof['documentOrigins']
    before = state(setup['initialSave'])
    snapshots = [read(folder, stage) for stage in ('acknowledged', 'recovered-archive', 'after-load')]
    acknowledged, recovered, loaded = map(state, snapshots)
    require(before == expected['fixture'] and all(s['profile'] == 'default' for s in [setup['initialSave'], *snapshots]), 'initial slots or profile')
    require(set(acknowledged['slots']) == {'0', '2', '4'} and all(acknowledged['slots'][k] == v for k, v in before['slots'].items())
            and acknowledged == recovered == loaded and [s['originTime'] for s in snapshots] == [first, last, last], 'durable archive mismatch')
    require(all(s['contents'] == snapshots[0]['contents'] for s in snapshots), 'changed archive member')
    for label, doc, slot in [('source-slot', first, '4'), ('new-slot', first, '2'), ('restored-slot', last, '2')]:
        menu = read(folder, label)
        require(menu['originTime'] == doc and menu['selected'] == slot, 'wrong slot: ' + label)
    require(any(s['id'] == 2 and '空' in s['label'] for s in read(folder, 'new-slot')['slots']), 'target occupied')
    complete, actual = read(folder, 'save-complete'), read(folder, 'restored-read')
    offered = [s['id'] for s in read(folder, 'restored-slot')['slots']]
    require(complete['originTime'] == first and '保存完成' in complete['text'] and '读取完成' in actual['text']
            and actual['originTime'] == last and offered == [0, 2, 4], 'unconfirmed guest save/load')
    pictures = {name: handoff.artwork(folder, name + '-chapter', 'late', references) for name in ('source', 'restored')}
    result = {'backend': backend, 'output': setup['live']['size'], 'lifecycle': proof, 'archiveBytes': acknowledged['bytes'],
              'archiveSha256': dict(zip(('confirmed', 'reactivated', 'loaded'), (s['sha256'] for s in (acknowledged, recovered, loaded)))),
              'slotSha256': acknowledged['slots'], 'loadMenu': offered, 'loadedSlot': 2, 'pictures': pictures}
    if name.startswith('touch-'):
        result['touchContactsByDocument'] = touch_contacts(folder, proof['documentOrigins'])
    return result


def collect(root, before_site, after_site):
    prior = read(ROOT / 'results/runs', 'edge-pentagram-save-handoff')
    refs = read(ROOT / 'results/runs', 'edge-pentagram-save-commit')['fixture']['references']
    sets = []
    for site in (before_site, after_site):
        files = read(site, 'publication-files')
        for path, receipt in files.items():
            actual = site / path
            with actual.open('rb') as stream:
                require(actual.stat().st_size == receipt['bytes'] and hashlib.file_digest(stream, 'sha256').hexdigest() == receipt['sha256'], 'static file mismatch: ' + path)
        require(files['pkg-threads/vitaslop_web_bg.wasm']['sha256'] == prior['threadedWasmSha256'], 'runtime differs')
        sets.append(files)
    a, b = sets
    require(a.keys() == b.keys() and [k for k in a if a[k] != b[k]] == ['ui/shell.js']
            and a['ui/shell.js']['sha256'] == prior['staticAssetSha256']['candidate']['ui/shell.js'], 'unexpected player changes')
    trials = {}
    for version, prefix in [('baseline', ''), ('candidate', 'new-')]:
        trials[version] = {key: collect_trial(root / (prefix + key), key, bool(prefix), prior, refs) for key in GROUPS}
    folder = root / 'new-gl'
    refresh = read(folder, 'ordinary-reload')
    require(refresh['before']['playing'] and refresh['before']['origin'] == trials['candidate']['gl']['lifecycle']['documentOrigins'][1]
            and refresh['after']['origin'] > refresh['before']['origin'] and not refresh['after']['wasDiscarded']
            and not refresh['after']['playing'] and refresh['after']['status'] == '启动环境已就绪' and '回收' not in refresh['after']['home'], 'ordinary reload control')
    idle_record = read(folder, 'idle-lifecycle')
    idle = lifecycle(idle_record, False)
    require(idle['documentOrigins'][0] == refresh['after']['origin'] and idle['status'] == '启动环境已就绪' and '回收' not in idle_record['after']['home'], 'idle discard control')
    header = {k: prior[k] for k in ('site', 'browser', 'gpu', 'titleId', 'sampleSha256', 'overlaySha256', 'physicalAndroid', 'ranking', 'gameThreads', 'queueLagRuleMs', 'threadedWasmSha256', 'fixture')}
    return {**header, 'method': 'chrome.tabs.discard', 'shellSha256': {'baseline': a['ui/shell.js']['sha256'], 'candidate': b['ui/shell.js']['sha256']},
            'coreRevision': prior['coreRevisions']['candidate'], 'trials': trials, 'controls': {'ordinaryReload': refresh['after'], 'idleDiscard': idle}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--baseline-site', type=Path)
    parser.add_argument('--site', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.root, args.baseline_site or args.root.parent / 'save-handoff/final-site', args.site or args.root / 'site')
    args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')
