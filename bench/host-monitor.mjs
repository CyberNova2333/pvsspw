// Linux host counters used by isolated browser acceptance runs.
import {readFile} from 'node:fs/promises';
import {availableParallelism, cpus, loadavg} from 'node:os';
import {execFileSync} from 'node:child_process';

const value = async path => (await readFile(path, 'utf8')).trim();

export async function hostMonitor() {
  const scope = (await value('/proc/self/cgroup')).split('\n').find(line => line.startsWith('0::')).slice(3);
  const affinity = (await value('/proc/self/status')).match(/^Cpus_allowed_list:\s*(.+)$/m)[1];
  const dedicated = /\/pvsspw-gpu-budget[-\w]*\.scope$/.test(scope);
  const tickHz = Number(execFileSync('getconf', ['CLK_TCK'], {encoding:'utf8'}));
  const meta = {scope, dedicated, affinity, tickHz, logicalCpus:cpus().length, available:availableParallelism()};
  const stat = '/sys/fs/cgroup'+scope+'/cpu.stat';
  async function sample() {
    const [cpu, group, pressure] = await Promise.all([
      value('/proc/stat'), dedicated ? value(stat) : '', value('/proc/pressure/cpu'),
    ]);
    const numbers = cpu.split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const busyTicks = numbers[0]+numbers[1]+numbers[2]+numbers[5]+numbers[6]+numbers[7];
    return {epochMs:Date.now(), busyTicks, scopeUs:dedicated ? Number(group.match(/^usage_usec (\d+)/m)[1]) : null,
      pressureUs:Number(pressure.match(/^some .*total=(\d+)/m)[1]), load1m:loadavg()[0]};
  }
  return {meta, sample};
}
