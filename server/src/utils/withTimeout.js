/** Rejects with a TimeoutError if the promise takes longer than `ms`. The work itself may still finish later. */
export function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
