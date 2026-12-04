// The game owns the contents and lifetime of the save. This view only returns a choice.
export function saveDialogView(dialog, send) {
  const title = dialog.querySelector('h2');
  const message = dialog.querySelector('p');
  const picker = dialog.querySelector('select');
  const slotGroup = dialog.querySelector('.save-slots') || dialog.querySelector('label');
  const previousSlot = dialog.querySelector('[data-action="previous-slot"]');
  const nextSlot = dialog.querySelector('[data-action="next-slot"]');
  const ok = dialog.querySelector('[data-action="ok"]');
  const cancel = dialog.querySelector('[data-action="cancel"]');
  const verbs = ['', '保存', '读取', '删除'];
  const held = new Set();
  const consumed = new Set();
  let prompt, keys = {};

  function choose(value) {
    if (!prompt) return;
    const id = prompt.id;
    show(null);
    send({type:'pv-save-answer', id, value});
  }
  function accept() {
    if (!prompt || ok.hidden || ok.disabled) return;
    if (prompt.storage === 'failed') {
      ok.disabled = true;
      send({type:'pv-save-retry', id:prompt.id});
      return;
    }
    choose(prompt.mode === 2 ? Number(picker.value) : 1);
  }
  function back() {
    if (prompt && !cancel.hidden) choose(prompt.buttons === 2 ? 2 : -1);
  }
  function updateAction() {
    if (prompt?.mode !== 2) return;
    const slot = prompt.slots.find(s => s.id === Number(picker.value));
    ok.textContent = slot?.exists && prompt.operation === 1 ? '覆盖槽位 ' + slot.id : verbs[prompt.operation];
    for (const [button, atEnd] of [[previousSlot, picker.selectedIndex <= 0], [nextSlot, picker.selectedIndex >= picker.length-1]]) {
      if (button) { button.hidden = picker.length < 2; button.disabled = atEnd; }
    }
  }
  function stepSlot(step) {
    if (prompt?.mode !== 2 || !picker.length) return;
    picker.selectedIndex = Math.max(0, Math.min(picker.length-1, picker.selectedIndex+step));
    updateAction();
  }
  function show(next) {
    prompt = next;
    if (!next) {
      if (dialog.open) dialog.close();
      return;
    }
    const {mode, operation, slots, buttons, messageType} = next;
    const verb = verbs[operation];
    title.textContent = verb + '游戏进度';
    const list = mode === 2;
    const messages = {
      1:'没有存档', 2:'确认' + verb + '这个存档？', 3:'覆盖已有存档？',
      4:'存储空间不足', 5:'正在' + verb + '…', 6:verb + '完成',
      7:'取消这次' + verb + '？', 8:'存档已损坏', 9:'存储空间不足，继续操作？', 12:'没有可导入的存档'
    };
    message.textContent = next.message || (list ? (slots.length ? '' : '没有可用的存档') :
      (messages[messageType] || (mode === 6 ? '正在' + verb + '…' : '请确认游戏的存档请求')));
    if (next.storage === 'writing') message.textContent = '正在将游戏进度写入浏览器，请稍候…';
    if (next.storage === 'failed') {
      const reason = next.storageError?.includes('QuotaExceededError') ? '浏览器存储空间不足' : (next.storageError || '写入失败');
      message.textContent = '进度尚未保存。' + reason + '。请保持页面打开，处理后重试。';
    }
    message.hidden = !message.textContent;
    slotGroup.hidden = !list || !slots.length;
    picker.replaceChildren();
    for (const s of slots) {
      const description = [s.title, s.subtitle].filter(Boolean).join(' · ') || (s.exists ? '已有存档' : '空');
      picker.add(new Option('槽位 ' + s.id + ' · ' + description, String(s.id)));
    }
    if (slots.length) picker.value = String(next.focus);
    ok.disabled = false;
    ok.hidden = next.storage === 'writing' || (list ? !slots.length : buttons === 0);
    ok.textContent = next.storage === 'failed' ? '重试保存' : '确认';
    cancel.hidden = !list && buttons !== 2;
    cancel.textContent = buttons === 2 ? '否' : '取消';
    updateAction();
    if (!dialog.open) dialog.showModal();
    (list && slots.length ? picker : buttons === 2 ? cancel : !ok.hidden ? ok : !cancel.hidden ? cancel : title).focus();
  }
  function route(code) {
    if (!prompt) return false;
    if (code === 'Escape' || code === keys.cross) back();
    else if (code === keys.circle) accept();
    else if (['ArrowUp','ArrowDown',keys.up,keys.down].includes(code) && !slotGroup.hidden) {
      const step = code === 'ArrowUp' || code === keys.up ? -1 : 1;
      stepSlot(step);
    } else if (code === 'Enter' && document.activeElement === picker) accept();
    else if (['Enter','Space'].includes(code) && [ok,cancel].includes(document.activeElement)) document.activeElement.click();
    else return false;
    return true;
  }
  // A held button that opened the dialog must be released before it can select a slot.
  function padKey({code,pressed}) {
    if (!pressed) { held.delete(code); consumed.delete(code); return false; }
    if (consumed.has(code)) return true;
    const repeated = held.has(code);
    held.add(code);
    if (!prompt) return false;
    if (!repeated) { consumed.add(code); route(code); }
    return true;
  }
  window.addEventListener('keydown', e => {
    if (consumed.has(e.code) || (prompt && (e.repeat || route(e.code)))) {
      consumed.add(e.code);
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  window.addEventListener('keyup', e => consumed.delete(e.code), true);
  dialog.addEventListener('cancel', e => { e.preventDefault(); back(); });
  ok.addEventListener('click', accept);
  cancel.addEventListener('click', back);
  previousSlot?.addEventListener('click', () => stepSlot(-1));
  nextSlot?.addEventListener('click', () => stepSlot(1));
  picker.addEventListener('change', updateAction);
  return {show, padKey, setKeys(map) { keys = map || {}; held.clear(); consumed.clear(); }, get open() {return !!prompt;}};
}
