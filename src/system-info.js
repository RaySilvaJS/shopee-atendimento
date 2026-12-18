import fs from 'node:fs/promises';
import os from 'node:os';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'N/D';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(' ');
}

function snapshotCpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

async function measureCpuUsagePercent(sampleMs = 250) {
  const start = snapshotCpuTimes();
  await new Promise(resolve => setTimeout(resolve, sampleMs));
  const end = snapshotCpuTimes();
  const totalDiff = end.total - start.total;
  const idleDiff = end.idle - start.idle;
  if (totalDiff <= 0) return null;
  return Math.max(0, Math.min(100, ((totalDiff - idleDiff) / totalDiff) * 100));
}

async function getDiskInfo(targetPath) {
  try {
    const stat = await fs.statfs(targetPath);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    const used = Math.max(0, total - free);
    const usedPct = total > 0 ? (used / total) * 100 : 0;
    return { total, used, free, usedPct };
  } catch {
    return null;
  }
}

function getNetworkLines() {
  const interfaces = os.networkInterfaces();
  const lines = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const item of entries || []) {
      if (!item.internal && item.family === 'IPv4') {
        lines.push(`${name}: ${item.address}`);
      }
    }
  }
  return lines;
}

export async function buildConnectedSystemMessage({
  config,
  rootDir,
  botNumber,
  groupName,
  groupJid,
  leadsCount,
  pendingBookingsCount
}) {
  const [cpuPct, disk] = await Promise.all([
    measureCpuUsagePercent(250),
    getDiskInfo(rootDir)
  ]);

  const cpus = os.cpus();
  const cpuModel = (cpus[0]?.model || 'Desconhecido').replace(/\s+/g, ' ').trim();
  const cpuSpeed = cpus[0]?.speed ? `${cpus[0].speed} MHz` : 'N/D';
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const usedMemPct = totalMem > 0 ? (usedMem / totalMem) * 100 : 0;
  const procMem = process.memoryUsage();
  const networks = getNetworkLines();

  let userName = 'N/D';
  try { userName = os.userInfo().username; } catch {}

  const nowFormatted = new Intl.DateTimeFormat('pt-BR', {
    timeZone: config.fusoHorario || 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'medium'
  }).format(new Date());

  const lines = [
    `🤖 *${config.nomeProjeto || 'Bot de Atendimento'} — CONECTADO*`,
    `📅 Horário: ${nowFormatted}`,
    `📱 WhatsApp do bot: ${botNumber || 'N/D'}`,
    `👥 Grupo interno: ${groupName ? `${groupName} (${groupJid})` : groupJid}`,
    '',
    '💻 *INFORMAÇÕES DO PC*',
    `• Máquina: ${os.hostname()} (usuário: ${userName})`,
    `• Sistema: ${os.version() || os.type()} (${os.platform()} ${os.release()} | ${os.arch()})`,
    `• PC ligado há: ${formatUptime(os.uptime())}`,
    `• CPU: ${cpuModel}`,
    `• Núcleos: ${cpus.length} threads | Clock base: ${cpuSpeed}${cpuPct !== null ? ` | Uso atual: ${cpuPct.toFixed(1)}%` : ''}`,
    `• Memória RAM: ${formatBytes(usedMem)} / ${formatBytes(totalMem)} (${usedMemPct.toFixed(1)}% em uso | ${formatBytes(freeMem)} livre)`,
    `• Memória do bot (Node): ${formatBytes(procMem.rss)} (heap: ${formatBytes(procMem.heapUsed)} / ${formatBytes(procMem.heapTotal)})`,
    disk
      ? `• Disco (${rootDir.slice(0, 2) || 'local'}): ${formatBytes(disk.used)} / ${formatBytes(disk.total)} (${disk.usedPct.toFixed(1)}% usado | ${formatBytes(disk.free)} livre)`
      : '• Disco: N/D',
    `• Rede IPv4: ${networks.length ? networks.join(' | ') : 'Nenhuma interface ativa'}`,
    `• Node.js: ${process.version} | PID: ${process.pid}`,
    '',
    '📊 *RESUMO LOCAL*',
    `• Leads registrados: ${leadsCount}`,
    `• Agendamentos ativos: ${pendingBookingsCount}`
  ];

  return lines.join('\n');
}
