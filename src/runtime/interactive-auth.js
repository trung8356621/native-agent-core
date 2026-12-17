'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Runs a Provider-owned interactive login in a real Windows console.
 * The controller captures only launcher failures; Provider OAuth/browser output stays in the visible terminal.
 */
function runInteractiveAuth(spec, {
  platform = process.platform,
  spawnImpl = spawn,
  systemRoot = process.env.SystemRoot || 'C:\\Windows',
} = {}) {
  if (!spec || !path.isAbsolute(spec.command)) {
    return Promise.reject(tagged('provider_error', 'Lệnh đăng nhập Provider phải là đường dẫn tuyệt đối.'));
  }
  if (platform !== 'win32') return runAttached(spec, spawnImpl);

  const controller = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
  const workingDirectory = path.resolve(spec.cwd || path.dirname(spec.command));
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Start-Process -FilePath ${psQuote(spec.command)} -ArgumentList @(${args.map(psQuote).join(', ')}) -WorkingDirectory ${psQuote(workingDirectory)} -WindowStyle Normal -Wait -PassThru`,
    'exit [int]$p.ExitCode',
  ].join('; ');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return waitForExit(spawnImpl(controller, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    cwd: workingDirectory,
    env: spec.env || process.env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  }), spec);
}

function runAttached(spec, spawnImpl) {
  return waitForExit(spawnImpl(spec.command, spec.args || [], {
    cwd: spec.cwd || process.cwd(), env: spec.env || process.env,
    shell: false, windowsHide: false, stdio: 'inherit',
  }), spec);
}

function waitForExit(child, spec) {
  return new Promise((resolve, reject) => {
    let launcherError = '';
    child.stderr && child.stderr.on('data', (chunk) => {
      launcherError = (launcherError + chunk.toString('utf8')).slice(-2000);
    });
    child.once('error', (err) => reject(tagged('provider_error', `Không mở được terminal đăng nhập: ${safeLauncherText(err.message)}`)));
    child.once('exit', (code, signal) => {
      if (code === 0) return resolve();
      const detail = safeLauncherText(launcherError);
      const command = [spec.displayCommand || path.basename(spec.command), ...(spec.args || [])].join(' ');
      reject(tagged('auth_required', [
        `Đăng nhập Provider chưa hoàn tất (${code == null ? signal : `exit code ${code}`}).`,
        detail ? `Windows launcher: ${detail}` : null,
        `Chạy lại lệnh chính thức trong terminal: ${command}. Nếu browser không tự mở, dùng URL/code mà CLI hiển thị trong terminal.`,
      ].filter(Boolean).join(' ')));
    });
  });
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function safeLauncherText(value) {
  const text = String(value || '');
  // PowerShell serializes progress/info streams as CLIXML on stderr — not a launcher error.
  if (/#< CLIXML|<Objs Version=|schemas\.microsoft\.com\/powershell\/2004\/04|<Obj S="progress"/.test(text) && !/<S S="Error">/.test(text)) return '';
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/((?:token|secret|password|api[_-]?key|cookie))\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .trim()
    .slice(0, 500);
}

function tagged(kind, message) {
  const error = new Error(message);
  error.kind = kind;
  return error;
}

module.exports = { runInteractiveAuth, psQuote, safeLauncherText };
