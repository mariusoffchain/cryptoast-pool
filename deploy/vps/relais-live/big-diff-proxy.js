// Stratum V1 relay in front of the pool: forwards every byte unchanged, except mining.authorize from
// large machines (user agent of mining.subscribe), whose password gets "d=<START_DIFF>" so the pool
// starts them at a suitable difficulty instead of 1000. A password that already has d= is kept.
// Usage: node big-diff-proxy.js <listenPort> <poolHost> <poolPort> <startDiff>
const net = require('net');
const [listenPort, poolHost, poolPort, startDiff] = process.argv.slice(2);
const BIG = /antminer|bmminer|bosminer|braiins|whatsminer|btminer/i;

net.createServer(client => {
    const pool = net.connect(Number(poolPort), poolHost);
    let buf = '';
    let big = false;
    const rewrite = line => {
        if (!line.includes('mining.subscribe') && !line.includes('mining.authorize')) return line;
        try {
            const msg = JSON.parse(line);
            if (msg.method === 'mining.subscribe' && Array.isArray(msg.params)) {
                big = BIG.test(String(msg.params[0] || ''));
            } else if (msg.method === 'mining.authorize' && Array.isArray(msg.params) && big) {
                const pass = String(msg.params[1] ?? '');
                if (!/(?:^|,)d=\d+(?:,|$)/.test(pass)) {
                    msg.params[1] = 'x,d=' + startDiff;
                    return JSON.stringify(msg);
                }
            }
        } catch { /* not JSON: forward unchanged */ }
        return line;
    };
    client.setNoDelay(true); pool.setNoDelay(true);
    client.on('data', chunk => {
        buf += chunk.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            pool.write(rewrite(buf.slice(0, i)) + '\n');
            buf = buf.slice(i + 1);
        }
        if (buf.length > 65536) { client.destroy(); pool.destroy(); }
    });
    pool.pipe(client);
    const close = () => { client.destroy(); pool.destroy(); };
    client.on('error', close); pool.on('error', close);
    client.on('close', close); pool.on('close', close);
}).listen(Number(listenPort), '127.0.0.1');
