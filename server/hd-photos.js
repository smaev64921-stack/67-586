/* Оригиналы фотографий товара: части по 512 КБ, файлы на постоянном DATA_DIR. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('./db');
const ROOT = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TMP = path.join(ROOT, 'hd-upload');
const FINAL = path.join(ROOT, 'hd-photos');
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(FINAL, { recursive: true });
db.exec(`CREATE TABLE IF NOT EXISTS hd_photos (id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL)`);
const MAX = 50 * 1024 * 1024;
const MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
const jobs = new Map();
function start(req, res){
  const mime = String(req.body?.mime || '').toLowerCase();
  const size = Number(req.body?.size);
  if(!MIME.has(mime) || !Number.isInteger(size) || size < 1 || size > MAX)
    return res.status(400).json({error:'Нужен JPG, PNG, WebP или AVIF до 50 МБ'});
  const id = crypto.randomUUID();
  const file = path.join(TMP, id);
  fs.writeFileSync(file, '');
  jobs.set(id, {file, mime, size, offset:0, owner:req.user.id});
  res.json({id});
}
async function chunk(req, res){
  const job = jobs.get(req.params.id);
  if(!job || job.owner !== req.user.id) return res.status(404).json({error:'Загрузка не найдена'});
  const offset = Number(req.query.offset);
  const buf = req.body;
  if(Buffer.isBuffer(buf) && offset < job.offset && offset + buf.length <= job.offset)
    return res.json({offset:job.offset});
  if(!Buffer.isBuffer(buf) || !buf.length || offset !== job.offset || offset + buf.length > job.size)
    return res.status(400).json({error:'Неверная часть фото'});
  try{
    await fs.promises.appendFile(job.file, buf);
    job.offset += buf.length;
    res.json({offset:job.offset});
  }catch(_){ res.status(500).json({error:'Не удалось записать часть фото'}); }
}
function finish(req, res){
  const job = jobs.get(req.params.id);
  if(!job || job.owner !== req.user.id) return res.status(404).json({error:'Загрузка не найдена'});
  if(job.offset !== job.size) return res.status(400).json({error:'Фото загружено не полностью'});
  const fd = fs.openSync(job.file, 'r');
  const signature = Buffer.alloc(16);
  try { fs.readSync(fd, signature, 0, 16, 0); } finally { fs.closeSync(fd); }
  const valid = job.mime === 'image/jpeg' ? signature[0] === 0xff && signature[1] === 0xd8
    : job.mime === 'image/png' ? signature.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
    : job.mime === 'image/webp' ? signature.toString('ascii',0,4) === 'RIFF' && signature.toString('ascii',8,12) === 'WEBP'
    : signature.toString('ascii',4,12).includes('avif');
  jobs.delete(req.params.id);
  if(!valid){ fs.unlinkSync(job.file); return res.status(400).json({error:'Файл не похож на изображение'}); }
  fs.renameSync(job.file, path.join(FINAL, req.params.id));
  db.prepare('INSERT INTO hd_photos (id,mime,size) VALUES (?,?,?)').run(req.params.id, job.mime, job.size);
  res.json({url:'/media/hd/' + req.params.id});
}
function serve(req, res){
  const row = db.prepare('SELECT id, mime, size FROM hd_photos WHERE id = ?').get(req.params.id);
  if(!row) return res.status(404).end();
  const file = path.join(FINAL, row.id);
  if(!fs.existsSync(file)) return res.status(404).end();
  res.setHeader('Content-Type', row.mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control','public, max-age=31536000, immutable');
  res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");
  res.setHeader('X-Content-Type-Options','nosniff');
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  let from = 0, to = row.size - 1;
  if(range){
    from = +range[1]; to = range[2] ? Math.min(+range[2], to) : to;
    if(from >= row.size || to < from) return res.status(416).end();
    res.status(206);
    res.setHeader('Content-Range', `bytes ${from}-${to}/${row.size}`);
  }
  res.setHeader('Content-Length', to - from + 1);
  fs.createReadStream(file, {start:from, end:to}).pipe(res);
}
module.exports = {start,chunk,finish,serve};
