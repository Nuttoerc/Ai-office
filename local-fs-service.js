/**
 * local-fs-service.js
 * บริการเชื่อมต่อโฟลเดอร์งานบนเครื่อง Mac ผ่าน File System Access API สำหรับฝ่ายไอที
 */

const ALLOWED_EXTENSIONS = ['.html', '.htm', '.js', '.gs', '.css', '.json', '.md', '.txt'];
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.vscode', '.idea', 'dist', 'build']);
const AUTO_CREATE_EXTENSIONS = ['.js', '.gs'];

let projectDirHandle = null;

function isSupported() {
  return typeof window.showDirectoryPicker === 'function';
}

async function connectFolder() {
  if (!isSupported()) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับ File System Access API (แนะนำให้ใช้ Chrome หรือ Edge ผ่าน localhost)');
  }
  projectDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
  return { name: projectDirHandle.name };
}

function getConnectedFolderName() {
  return projectDirHandle ? projectDirHandle.name : null;
}

function disconnectFolder() {
  projectDirHandle = null;
}

function hasAllowedExtension(filename) {
  const lower = filename.toLowerCase();
  return ALLOWED_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function isAutoCreateAllowed(filename) {
  const lower = filename.toLowerCase();
  return AUTO_CREATE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function normalizePath(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

async function listFilesRecursive(dirHandle, prefix = '') {
  const results = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (name.startsWith('.') && name !== '.env.example') continue;
    if (handle.kind === 'directory') {
      if (IGNORED_DIRS.has(name)) continue;
      const subFiles = await listFilesRecursive(handle, prefix ? `${prefix}/${name}` : name);
      results.push(...subFiles);
    } else if (handle.kind === 'file' && hasAllowedExtension(name)) {
      results.push(prefix ? `${prefix}/${name}` : name);
    }
  }
  return results.sort();
}

async function getFileHandleByPath(relativePath, create = false) {
  if (!projectDirHandle) {
    throw new Error('ยังไม่ได้เชื่อมต่อโฟลเดอร์งาน กรุณากดปุ่ม "เชื่อมโฟลเดอร์งาน" ก่อนครับ');
  }
  const clean = normalizePath(relativePath);
  if (!clean) throw new Error('ไม่ได้ระบุชื่อไฟล์ (path)');

  const parts = clean.split('/').filter(Boolean);
  const fileName = parts.pop();
  let currentDir = projectDirHandle;

  for (const dirName of parts) {
    currentDir = await currentDir.getDirectoryHandle(dirName, { create });
  }
  return await currentDir.getFileHandle(fileName, { create });
}

async function checkFileExists(relativePath) {
  try {
    await getFileHandleByPath(relativePath, false);
    return true;
  } catch (err) {
    if (err && err.name === 'NotFoundError') return false;
    throw err;
  }
}

async function readLocalFile(relativePath) {
  const handle = await getFileHandleByPath(relativePath, false);
  const file = await handle.getFile();
  const content = await file.text();
  return {
    path: normalizePath(relativePath),
    size: file.size,
    content
  };
}

async function writeLocalFile(relativePath, content, description = '') {
  const cleanPath = normalizePath(relativePath);
  const exists = await checkFileExists(cleanPath);
  const descText = description ? `\nรายละเอียด: ${description}` : '';

  if (exists) {
    const approved = window.confirm(
      `⚠️ ขออนุญาตแก้ไขไฟล์เดิม\n\nไฟล์: ${cleanPath}${descText}\n\nต้องการอนุญาตให้บันทึกทับไฟล์เดิมหรือไม่?`
    );
    if (!approved) {
      return { status: 'cancelled', path: cleanPath, existed: true, description };
    }
  } else if (!isAutoCreateAllowed(cleanPath)) {
    const approved = window.confirm(
      `📄 ขออนุญาตสร้างไฟล์ใหม่\n\nไฟล์: ${cleanPath}${descText}\n\nต้องการอนุญาตให้สร้างไฟล์นี้หรือไม่?`
    );
    if (!approved) {
      return { status: 'cancelled', path: cleanPath, existed: false, description };
    }
  }

  const handle = await getFileHandleByPath(cleanPath, true);
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();

  return {
    status: 'written',
    path: cleanPath,
    existed: exists,
    autoCreated: !exists && isAutoCreateAllowed(cleanPath),
    description
  };
}
async function handleAILocalFSAction(aiResponseText) {
  const text = aiResponseText || '';
  const writeTagRegex = /<local_fs_write\s+path="([^"]+)"(?:\s+desc="([^"]*)")?\s*>\r?\n?([\s\S]*?)<\/local_fs_write>/gi;
  const writeMatches = Array.from(text.matchAll(writeTagRegex));

  // ลบเนื้อหาใน <local_fs_write> ออกก่อน เพื่อไม่ให้ regex ไปจับตัวอย่าง local_fs_action ที่อยู่ในโค้ดไฟล์
  const textWithoutWrites = text.replace(writeTagRegex, '');
  const actionRegex = /```local_fs_action\s*([\s\S]*?)```/gi;
  const actionMatches = Array.from(textWithoutWrites.matchAll(actionRegex));

  if (!actionMatches.length && !writeMatches.length) return null;

  const outputs = [];

  for (const m of actionMatches) {
    const payload = JSON.parse(m[1].trim());
    const action = payload.action;

    if (action === 'listFiles' || action === 'list_files') {
      if (!projectDirHandle) {
        throw new Error('ยังไม่ได้เชื่อมต่อโฟลเดอร์งาน กรุณากดปุ่ม "เชื่อมโฟลเดอร์งาน" ก่อนครับ');
      }
      const files = await listFilesRecursive(projectDirHandle);
      outputs.push({ action: 'listFiles', data: { folderName: projectDirHandle.name, files } });
    } else if (action === 'readFile' || action === 'read_file') {
      const data = await readLocalFile(payload.path || payload.filePath);
      outputs.push({ action: 'readFile', data });
    } else {
      throw new Error(`ไม่รองรับคำสั่ง local_fs_action: ${action}`);
    }
  }

  for (const m of writeMatches) {
    const filePath = m[1].trim();
    const description = (m[2] || '').trim();
    const codeContent = m[3];

    const data = await writeLocalFile(filePath, codeContent, description);
    outputs.push({ action: 'writeFile', data });
  }

  return outputs;
}

function cleanLocalFSActionText(aiResponseText) {
  return (aiResponseText || '')
    .replace(/<local_fs_write\s+path="[^"]+"(?:\s+desc="[^"]*")?\s*>[\s\S]*?<\/local_fs_write>/gi, '')
    .replace(/```local_fs_action\s*[\s\S]*?```/gi, '')
    .trim();
}







function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatLocalFSResults(outputs) {
  if (!Array.isArray(outputs) || !outputs.length) return '';

  return outputs.map(({ action, data }) => {
    if (action === 'listFiles') {
      const list = data.files.length
        ? data.files.map(f => `- \`${f}\``).join('\n')
        : '- (ไม่พบไฟล์โค้ดในโฟลเดอร์นี้)';
      return `**📂 รายการไฟล์ในโฟลเดอร์ "${data.folderName}" (${data.files.length} ไฟล์):**\n${list}`;
    }

    if (action === 'readFile') {
      return `**📄 อ่านไฟล์ \`${data.path}\` เรียบร้อย (${data.size} bytes)**\n<details><summary>คลิกเพื่อดูเนื้อหาไฟล์</summary>\n\n\`\`\`\n${escapeHtml(data.content)}\n\`\`\`\n</details>`;
    }

    if (action === 'writeFile') {
      const descLine = data.description ? `\n> หน้าที่ของไฟล์: ${data.description}` : '';
      if (data.status === 'cancelled') {
        return `⛔ ยกเลิกการเขียนไฟล์ \`${data.path}\` (ไม่ได้รับอนุญาตจากผู้ใช้)`;
      }
      if (data.existed) {
        return `✅ แก้ไขไฟล์เดิม \`${data.path}\` เรียบร้อยแล้ว (ได้รับอนุญาตแล้ว)${descLine}`;
      }
      if (data.autoCreated) {
        return `🆕 สร้างไฟล์ใหม่ \`${data.path}\` อัตโนมัติเรียบร้อยแล้ว${descLine}`;
      }
      return `✅ สร้างไฟล์ใหม่ \`${data.path}\` เรียบร้อยแล้ว${descLine}`;
    }

    return '✅ ดำเนินการกับโฟลเดอร์งานเรียบร้อยแล้ว';
  }).join('\n\n');
}

window.LocalFSService = {
  isSupported,
  connectFolder,
  disconnectFolder,
  getConnectedFolderName,
  handleAIAction: handleAILocalFSAction,
  cleanText: cleanLocalFSActionText,
  formatResults: formatLocalFSResults
};