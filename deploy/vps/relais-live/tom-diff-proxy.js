// Stratum V1 relay for one farm: forwards every byte unchanged, except the password of
// mining.authorize, which is replaced by "d=<START_DIFF>" so the pool starts these large
// machines at a suitable difficulty. Usage: node tom-diff-proxy.js <listenPort> <poolHost> <poolPort> <startDiff>
const net = require('net');
const [listenPort, poolHost, poolPort, startDiff] = process.argv.slice(2);

function rewrite(line) {
    if (!line.includes('mining.authorize')) return line;
    try {
        const msg = JSON.parse(line);
        if (msg.method === 'mining.authorize' && Array.isArray(msg.params)) {
            msg.params[1] = 'd=' + startDiff;
            return JSON.stringify(msg);
        }
    } catch { /* not JSON: forward unchanged */ }
    return line;
}

net.createServer(client => {
    const pool = net.connect(Number(poolPort), poolHost);
    let buf = '';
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
