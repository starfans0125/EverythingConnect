// User values are argv/stdin data, never part of either script's source.
export const vaultHelper = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { O_RDONLY, O_WRONLY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
const [action, value, mode = 'overwrite'] = process.argv.slice(1);
const configured = process.env.EC_VAULT_DIR;
const vaultInfo = fs.lstatSync(configured);
if (!vaultInfo.isDirectory()) throw Error('Vault must be a directory, not a symlink');
const root = fs.realpathSync(configured);
const maxBytes = 1024 * 1024;
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

function inspect(file) {
  if (!sameFile(vaultInfo, fs.lstatSync(root))) throw Error('Vault directory changed');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info) {
    if (info.isSymbolicLink()) throw Error('Symlinks are not allowed in vault paths');
    const actual = fs.realpathSync(file);
    const relative = path.relative(root, actual);
    if (actual !== file || path.isAbsolute(relative) ||
        relative === '..' || relative.startsWith('..' + path.sep)) {
      throw Error('Symlinks and paths outside the vault are not allowed');
    }
  }
  return info;
}

function notePath(relative, create) {
  const parts = relative.split('/');
  if (!/\.md$/i.test(relative) || /[\\:\x00-\x1f\x7f]/.test(relative) ||
      parts.some(part => !part || part === '.' || part === '..')) {
    throw Error('Expected a relative Markdown path without traversal');
  }
  const name = parts.pop();
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    let info = inspect(dir);
    if (!info && create) {
      if (!inspect(path.dirname(dir))?.isDirectory()) throw Error('Note parent is not a vault directory');
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      info = inspect(dir);
    }
    if (!info?.isDirectory()) throw Error('Note parent is not a vault directory');
  }
  return path.join(dir, name);
}

function withNote(file, writing, job) {
  if (!inspect(path.dirname(file))?.isDirectory()) throw Error('Note parent is not a vault directory');
  const previous = inspect(file);
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw Error('Note must be a regular file without hard links');
  const flags = O_NOFOLLOW | O_NONBLOCK | (writing ? O_WRONLY |
    (previous ? 0 : O_CREAT | O_EXCL) | (mode === 'append' ? O_APPEND : 0) : O_RDONLY);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || !sameFile(info, inspect(file)) || (previous && !sameFile(info, previous))) {
      throw Error('Note changed while being opened');
    }
    return job(fd, info);
  } finally { fs.closeSync(fd); }
}

function readNote(file) {
  return withNote(file, false, (fd, info) => {
    if (info.size > maxBytes) throw Error('Note exceeds 1 MiB');
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== info.size) throw Error('Note changed while being read');
    return bytes.toString('utf8', 0, used);
  });
}

function* notes() {
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop();
    if (!inspect(dir)?.isDirectory()) continue;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const children = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) children.push(file);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const info = inspect(file);
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (info?.isFile() && info.nlink === 1) yield { file, path: relative, info };
      }
    }
    for (let i = children.length - 1; i >= 0; i--) dirs.push(children[i]);
  }
}

function run() {
  if (action === 'read') return { path: value, content: readNote(notePath(value, false)) };
  if (action === 'upsert') {
    const content = fs.readFileSync(0);
    if (content.length > maxBytes) throw Error('Note exceeds 1 MiB');
    return withNote(notePath(value, true), true, (fd, info) => {
      if (mode === 'append' && info.size + content.length > maxBytes) throw Error('Note exceeds 1 MiB');
      if (mode !== 'append') fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, content);
      return { path: value, bytesWritten: content.length, mode };
    });
  }
  const rows = [];
  const query = action === 'search' ? value.toLowerCase() : undefined;
  for (const note of notes()) {
    if (query === undefined) {
      rows.push({ path: note.path, modifiedAt: note.info.mtime.toISOString() });
      if (rows.length >= 1000) break;
    } else if (note.info.size <= maxBytes) {
      const lines = readNote(note.file).split(/\r\n|\n|\r/);
      for (let i = 0; i < lines.length; i++) {
        const at = lines[i].toLowerCase().indexOf(query);
        if (at < 0) continue;
        const start = Math.max(0, at - 40);
        rows.push({ path: note.path, line: i + 1, snippet: lines[i].slice(start, start + 320) });
        if (rows.length >= 200) return rows;
      }
    }
  }
  return rows;
}
try { process.stdout.write(JSON.stringify(run())); }
catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
`;

export const blenderSummaryPrefix = "EC_BLENDER_SCENE ";
export const blenderSummary = `
import bpy
import json
scene = bpy.context.scene
objects = sorted(scene.objects, key=lambda item: item.name)
print(${JSON.stringify(blenderSummaryPrefix)} + json.dumps({
    "scene": scene.name,
    "frameRange": {"start": scene.frame_start, "end": scene.frame_end},
    "objects": [{"name": obj.name, "type": obj.type} for obj in objects],
    "meshes": sorted(mesh.name for mesh in bpy.data.meshes),
    "cameras": [obj.name for obj in objects if obj.type == "CAMERA"],
    "materials": sorted(mat.name for mat in bpy.data.materials),
}), flush=True)
`;
