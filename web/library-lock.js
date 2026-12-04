// SPDX-License-Identifier: AGPL-3.0-only
// The browser releases the worker's exclusive file handle when its tab disappears.
const busy = '另一标签页正在游玩或写入文件。请先在该页保存并退出，再回到这里重试。';
function exchange(worker, command) {
  return new Promise((resolve, reject) => {
    worker.onmessage = event => resolve(event.data);
    worker.onerror = event => reject(Error(event.message || '浏览器未能启动游戏库锁定线程'));
    worker.onmessageerror = () => reject(Error('浏览器未能读取游戏库锁定结果'));
    worker.postMessage(command);
  });
}

async function withFileLock(work, hasWebLock) {
  const worker = new Worker(new URL('./library-lock-worker.js', import.meta.url));
  try {
    const result = await exchange(worker, hasWebLock ? 'acquire-with-web-lock' : 'acquire');
    if (result.state === 'busy') throw Error(busy);
    if (result.state !== 'held') throw Error('无法锁定游戏库。' + result.reason);
    try {
      return await work();
    } finally {
      const released = await exchange(worker, 'release');
      if (released.state !== 'released') throw Error('无法释放游戏库锁。' + released.reason);
    }
  } finally {
    worker.terminate();
  }
}

export function storageLock(work) {
  if (!navigator.locks?.request) return withFileLock(work, false);
  // Retain the Web Lock used by earlier workbench releases. Current tabs also
  // share the file lock when only one of them exposes Web Locks.
  return navigator.locks.request('pvsspw-library', {ifAvailable:true}, lock => {
    if (!lock) throw Error(busy);
    return withFileLock(work, true);
  });
}
