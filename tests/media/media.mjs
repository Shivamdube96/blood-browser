#!/usr/bin/env node
// End-to-end check of `media`: what a page shows ends up as whole files on disk, and nothing else does.
// usage: node tests/media/media.mjs path/to/blood-browser
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const bin = path.resolve(process.argv[2] ?? 'out/blood-browser');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
// Larger than the 64 MiB that a page's own requests may bring.
const VIDEO = crypto.randomBytes(1 << 20), PARTS = 80, SOUND = crypto.randomBytes(5000);
const PAGE = `<!doctype html><title>Media</title><style>body{background:url(/bg.png)}</style>
<img src=/a.png><img src=/a.png><img src=/lazy.png loading=lazy style="margin-top:9000px"><img src=/gone.png><img src=/liar.png>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
<video poster=/poster.png><source src=/live.m3u8><source src=/clip.mp4></video><audio src="/sound?id=7"></audio>
<video src=/cut.mp4></video><iframe src=/frame></iframe>
<script>setTimeout(() => { const i = new Image(); i.src = '/late.png'; document.body.append(i); }, 20)</script>`;
const seen = [];
const server = http.createServer(async (req, res) => {
  const url = req.url;
  seen.push({ url, cookie: req.headers.cookie, referer: req.headers.referer });
  const send = (code, type, body, more = {}) => { res.writeHead(code, { 'content-type': type, 'content-length': body.length, ...more }); res.end(body); };
  if (url === '/') send(200, 'text/html', Buffer.from(PAGE), { 'set-cookie': 'visit=1; Path=/' });
  else if (url === '/frame') send(200, 'text/html', Buffer.from('<img src=/inside.png>'));
  else if (url === '/liar.png') send(200, 'text/html', Buffer.from('<p>log in'));
  else if (url === '/gone.png') send(404, 'image/png', PNG);
  else if (url === '/clip.mp4') {
    if (!/visit=1/.test(req.headers.cookie ?? '')) return send(403, 'text/plain', Buffer.from('no'));
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': PARTS * VIDEO.length });
    for (let i = 0; i < PARTS && !res.destroyed; i++) if (!res.write(VIDEO)) await new Promise((r) => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
    res.end();
  } else if (url === '/cut.mp4') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 9000 }); res.write(SOUND); setTimeout(() => res.destroy(), 50); }
  else if (url === '/sound?id=7') send(200, 'audio/mpeg', SOUND);
  else if (url.endsWith('.png')) send(200, 'image/png', PNG);
  else send(404, 'text/plain', Buffer.from('no'));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
const run = (...args) => new Promise((resolve) => {
  const p = spawn(bin, ['media', ...args], { timeout: 40000, cwd: dir }), out = [], err = [];
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => err.push(d));
  p.on('close', (code) => { const text = Buffer.concat(out).toString(); let json; try { json = JSON.parse(text); } catch {} resolve({ code, text, json, err: Buffer.concat(err).toString() }); });
});
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${String(detail).slice(0, 1500)}`}`); };
const files = (d) => fs.existsSync(path.join(dir, d)) ? fs.readdirSync(path.join(dir, d)).sort() : [];

const all = await run(`${base}/`, '--download-dir', 'all', '--pick', 'all');
check('a page with failures exits 4 and still reports', all.code === 4 && !!all.json, all.err + all.text);
const by = (u) => all.json?.files.find((f) => f.url === base + u) ?? {};
check('exactly the media is on disk', files('all').join() === 'a.png,bg.png,clip.mp4,image.gif,inside.png,late.png,lazy.png,poster.png,sound.mp3', files('all'));
check('pictures arrive whole', files('all').includes('a.png') && fs.readFileSync(path.join(dir, 'all/a.png')).equals(PNG));
const clip = path.join(dir, 'all/clip.mp4');
check('a video over 64 MiB arrives whole, with the page\'s cookies', fs.existsSync(clip) && fs.statSync(clip).size === PARTS * VIDEO.length && fs.readFileSync(clip).subarray(-VIDEO.length).equals(VIDEO), JSON.stringify(by('/clip.mp4')));
check('a sound gets an ending', fs.existsSync(path.join(dir, 'all/sound.mp3')) && fs.readFileSync(path.join(dir, 'all/sound.mp3')).equals(SOUND));
check('a missing picture is a failure', by('/gone.png').status === 'failed' && by('/gone.png').reason === 'HTTP 404', JSON.stringify(by('/gone.png')));
check('a login page is not a picture', by('/liar.png').status === 'failed' && by('/liar.png').reason.includes('text/html'), JSON.stringify(by('/liar.png')));
check('a cut connection leaves no file', by('/cut.mp4').status === 'failed', JSON.stringify(by('/cut.mp4')));
check('the report counts', all.json?.saved === 9 && all.json?.failed === 3 && all.json?.skipped === 0, JSON.stringify(all.json));
check('servers hear which page asked', seen.filter((r) => r.url === '/clip.mp4').every((r) => r.referer === `${base}/`), JSON.stringify(seen.filter((r) => r.url === '/clip.mp4')));

const some = await run(`${base}/`, '--download-dir', 'some', '--media-types', 'video,audio', '--max-file-size', '1', '--pick', 'all');
check('types and the size limit hold', files('some').join() === 'sound.mp3' && some.json?.files.find((f) => f.url.endsWith('clip.mp4')).reason.includes('--max-file-size'), files('some') + some.text);
const before = seen.length, list = await run(`${base}/`, '--list-only');
check('a list saves nothing', list.code === 0 && list.json?.files.length === 12 && !files('media').length && !seen.slice(before).some((r) => r.url === '/clip.mp4'), list.text);
const act = await run(`${base}/frame`, '--list-only', '--actions', JSON.stringify([{ evaluate: `document.body.style.background = 'url(/after.png)'` }]));
check('a background set by an action counts', act.json?.files.some((f) => f.url === `${base}/after.png`), act.text + act.err);
const live = await run('--html', `<video src="${base}/live.m3u8"></video>`, base, '--download-dir', 'live', '--pick', 'all');
check('a streamed video is skipped, and says so', live.code === 0 && live.json?.skipped === 1 && !files('live').length, live.text + live.err);
const again = await run('--html', `<img src="${base}/a.png">`, base, '--download-dir', 'all', '--pick', 'all');
check('a second visit replaces nothing', again.code === 0 && files('all').includes('a (1).png'), files('all'));
const plain = await run('--html', '<p>words', base, '--download-dir', 'none', '--pick', 'all');
check('a page without media is no failure', plain.code === 0 && plain.json?.files.length === 0, plain.text + plain.err);
const own = path.join(dir, 'own.png');
fs.writeFileSync(own, PNG);
const disk = await run('--html', `<img src="${pathToFileURL(own)}">`, `${base}/`, '--download-dir', 'disk', '--pick', 'all');
check('a web page cannot copy local files', disk.code === 4 && !files('disk').length, files('disk') + disk.text);
fs.writeFileSync(path.join(dir, 'own.html'), '<img src=own.png>');
const local = await run(pathToFileURL(path.join(dir, 'own.html')).href, '--download-dir', 'local', '--pick', 'all');
check('a local page may', local.code === 0 && files('local').join() === 'own.png', local.text + local.err);
const quiet = await run(`${base}/`, '--download-dir', 'quiet');
check('without a terminal or --pick nothing is saved', quiet.code === 0 && quiet.json?.files.length === 12 && quiet.json.files.every((f) => f.status === 'listed') && !files('quiet').length, quiet.text + quiet.err);
const at = (u) => quiet.json?.files.find((f) => f.url === base + u)?.number;
const asked = seen.length, one = await run(`${base}/`, '--download-dir', 'one', '--pick', `${at('/sound?id=7')}`);
check('--pick saves that file only', one.code === 0 && files('one').join() === 'sound.mp3' && one.json?.saved === 1 && !seen.slice(asked).some((r) => r.url === '/clip.mp4'), files('one') + one.text);
const far = await run(`${base}/`, '--download-dir', 'far', '--pick', '99');
check('a number that is not in the list is an error', far.code === 2 && !files('far').length, far.text + far.err);
if (process.platform !== 'win32') {
  // The question needs a terminal: Python makes one.
  const TTY = `import os,pty,sys
pid,fd=pty.fork()
if pid==0: os.execv(sys.argv[2],sys.argv[2:])
out=b'';answers=sys.argv[1].split('|')
while True:
    try: d=os.read(fd,4096)
    except OSError: break
    if not d: break
    out+=d
    if answers and out.count(b'Press Enter for none.')>len(sys.argv[1].split('|'))-len(answers): os.write(fd,(answers.pop(0)+'\\n').encode())
sys.stdout.buffer.write(out);sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))`;
  const talk = (answers, ...args) => new Promise((resolve) => {
    const p = spawn('python3', ['-c', TTY, answers, bin, 'media', ...args], { timeout: 30000, cwd: dir, env: { ...process.env, CI: '1' } }), out = [];
    p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => out.push(d));
    p.on('close', (code) => resolve({ code, text: Buffer.concat(out).toString() }));
  });
  const said = await talk(`99|${at('/a.png')},${at('/sound?id=7')}`, `${base}/`, '--download-dir', 'said');
  check('a terminal shows the list, asks again after a wrong number, and saves the picks', said.code === 0 && files('said').join() === 'a.png,sound.mp3' && said.text.includes('clip.mp4') && said.text.includes('Use numbers from 1 to 12.') && said.text.includes('Saved said/a.png'), said.code + said.text);
  const none = await talk('', `${base}/`, '--download-dir', 'nothing');
  check('Enter saves nothing', none.code === 0 && !files('nothing').length && none.text.includes('Nothing saved.'), none.code + none.text);
  const two = await run(`${base}/frame`, `${base}/frame`, '--download-dir', 'p{n}', '--pick', 'all');
  check('several pages, a directory each', two.code === 0 && files('p1').join() === 'inside.png' && files('p2').join() === 'inside.png' && two.text.trim().split('\n').length === 2, two.text + two.err);
}
server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
