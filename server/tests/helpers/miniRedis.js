import net from 'node:net';

/**
 * Test stand-in for Redis: a TCP server that speaks the Redis protocol to the real ioredis client and implements only the
 * commands this project uses. It is NOT Redis, so it proves our handling of interruptions, not Redis behaviour itself.
 * Stream entries survive stop() and start(), like a Redis server that comes back with its data.
 */
export function createMiniRedis() {
  const streams = new Map();
  const sockets = new Set();
  const waiting = new Set();
  let server = null;
  let port = 0;
  let counter = 0;
  const bulk = (v) => (v === null ? '$-1\r\n' : Array.isArray(v) ? `*${v.length}\r\n${v.map(bulk).join('')}` : `$${Buffer.byteLength(v)}\r\n${v}\r\n`);
  const after = (a, b) => { const [x, y] = [a, b].map((s) => s.split('-').map(Number)); return x[0] > y[0] || (x[0] === y[0] && x[1] > y[1]); };
  const entries = (key) => streams.get(key) ?? streams.set(key, []).get(key);

  function add(key, fields) {
    counter += 1;
    const id = `${Date.now()}-${counter}`;
    entries(key).push([id, fields]);
    for (const w of [...waiting]) w.check();
    return id;
  }

  function run(args, reply) {
    const name = args[0].toUpperCase();
    if (name === 'PING') return reply('+PONG\r\n');
    if (name === 'INFO') return reply(bulk('redis_version:7.0.0\r\nloading:0\r\n'));
    if (name === 'XADD') return reply(bulk(add(args[1], args.slice(args.indexOf('*') + 1))));
    if (name === 'XREVRANGE') return reply(bulk(entries(args[1]).slice(-1)));
    if (name === 'XREAD') {
      const at = args.findIndex((a) => a.toUpperCase() === 'STREAMS');
      const [key, last] = args.slice(at + 1);
      const block = Number(args[args.findIndex((a) => a.toUpperCase() === 'BLOCK') + 1]);
      const found = () => entries(key).filter(([id]) => after(id, last));
      if (found().length > 0) return reply(bulk([[key, found()]]));
      const wait = { check() { if (found().length > 0) finish(bulk([[key, found()]])); } };
      const finish = (text) => { clearTimeout(timer); waiting.delete(wait); reply(text); };
      const timer = setTimeout(() => finish('*-1\r\n'), block);
      waiting.add(wait);
      return undefined;
    }
    return reply(['CLIENT', 'QUIT', 'SELECT'].includes(name) ? '+OK\r\n' : `-ERR unknown command ${name}\r\n`);
  }

  function accept(socket) {
    sockets.add(socket);
    let buffer = '';
    socket.setEncoding('latin1');
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const head = /^\*(\d+)\r\n/.exec(buffer);
        if (!head) return;
        let at = head[0].length;
        const args = [];
        for (let i = 0; i < Number(head[1]); i += 1) {
          const size = /^\$(\d+)\r\n/.exec(buffer.slice(at, at + 20));
          if (!size || buffer.length < at + size[0].length + Number(size[1]) + 2) return;
          at += size[0].length;
          args.push(Buffer.from(buffer.slice(at, at + Number(size[1])), 'latin1').toString('utf8'));
          at += Number(size[1]) + 2;
        }
        buffer = buffer.slice(at);
        run(args, (text) => { if (!socket.destroyed) socket.write(text); });
      }
    });
  }

  return {
    add,
    entries,
    url: () => `redis://127.0.0.1:${port}`,
    start: () => new Promise((resolve) => { server = net.createServer(accept); server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(); }); }),
    stop: () => new Promise((resolve) => { server.close(resolve); for (const s of sockets) s.destroy(); }),
  };
}
