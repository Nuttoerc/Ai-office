/**
 * drive-service.js
 * บริการเชื่อมต่อ Google Drive ผ่าน Google Apps Script สำหรับงานด้านการพัสดุ
 */

const GAS_PROCUREMENT_URL = 'https://script.google.com/macros/s/AKfycbxMMu-abQfdHPWXBwLEk0b3vyYcoEhl8V3FQLqoC3DsZGbjVuUTvBWxvKybAtrnifTG/exec';

async function callProcurementDriveAPI(payload) {
  if (!GAS_PROCUREMENT_URL) {
    throw new Error('กรุณาระบุ GAS_PROCUREMENT_URL ในไฟล์ drive-service.js');
  }

  const response = await fetch(GAS_PROCUREMENT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload)
  });

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || 'เกิดข้อผิดพลาดในการเชื่อมต่อ Google Drive');
  }
  return { action: result.action || payload.action, data: result.data };
}

async function handleAIDriveAction(aiResponseText) {
  const regex = /```drive_action\s*([\s\S]*?)```/gi;
  const matches = Array.from((aiResponseText || '').matchAll(regex));
  if (!matches.length) return null;

  const outputs = [];
  for (const m of matches) {
    const payload = JSON.parse(m[1].trim());
    const res = await callProcurementDriveAPI(payload);
    outputs.push(res);
  }
  return outputs;
}

function cleanDriveActionText(aiResponseText) {
  return (aiResponseText || '').replace(/```drive_action\s*[\s\S]*?```/gi, '').trim();
}

function formatDriveResults(outputs) {
  if (!Array.isArray(outputs) || !outputs.length) return '';

  return outputs.map(({ action, data }) => {
    if (action === 'listFiles' && data) {
      const folderLines = (data.folders || []).length
        ? data.folders.map(f => `- 📁 [${f.name}](${f.url}) \`(folderId: ${f.id})\``).join('\n')
        : '- (ไม่มีโฟลเดอร์ย่อย)';
      const fileLines = (data.files || []).length
        ? data.files.map(f => `- 📄 [${f.name}](${f.url}) \`(fileId: ${f.id})\``).join('\n')
        : '- (ไม่มีไฟล์)';
      return `**📂 รายการในโฟลเดอร์ "${data.currentFolder.name}"**\n**โฟลเดอร์ย่อย (${data.folders.length}):**\n${folderLines}\n**ไฟล์ (${data.files.length}):**\n${fileLines}`;
    }

    if (action === 'createFolder' && data) {
      return `${data.existed ? 'ℹ️ มีโฟลเดอร์อยู่แล้ว' : '✅ สร้างโฟลเดอร์แล้ว'}: 📁 [${data.name}](${data.url}) \`(folderId: ${data.id})\``;
    }

    if (action === 'createFolders' && Array.isArray(data)) {
      const lines = data.map(f => `- ${f.existed ? 'มีอยู่แล้ว' : 'สร้างใหม่'}: 📁 [${f.name}](${f.url}) \`(folderId: ${f.id})\``).join('\n');
      return `**✅ จัดการโฟลเดอร์ย่อยเรียบร้อย (${data.length} รายการ):**\n${lines}`;
    }

    if (action === 'renameFile' && data) {
      return `✅ เปลี่ยนชื่อเรียบร้อย: \`${data.oldName}\` ➔ **${data.newName}**`;
    }

    if (action === 'moveFile' && data) {
      return `✅ ย้ายไฟล์ **${data.name}** ไปยังโฟลเดอร์ **${data.movedTo}** เรียบร้อย`;
    }

    if (action === 'organizeBatch' && Array.isArray(data)) {
      const ok = data.filter(x => x.status === 'success');
      const fail = data.filter(x => x.status !== 'success');
      const lines = ok.map(x => `- ✅ \`${x.oldName}\` ➔ **${x.newName}**${x.movedTo ? ` (ย้ายไป: ${x.movedTo})` : ''}`);
      if (fail.length) {
        lines.push(...fail.map(x => `- ❌ \`${x.fileId}\`: ${x.message}`));
      }
      return `**✅ จัดระเบียบไฟล์เสร็จสิ้น (สำเร็จ ${ok.length} / ไม่สำเร็จ ${fail.length}):**\n${lines.join('\n')}`;
    }

    return '✅ ดำเนินการบน Google Drive เรียบร้อยแล้ว';
  }).join('\n\n');
}

window.DriveService = {
  callAPI: callProcurementDriveAPI,
  handleAIAction: handleAIDriveAction,
  cleanText: cleanDriveActionText,
  formatResults: formatDriveResults
};