'use strict';

const net = require('node:net');
const { execFile } = require('node:child_process');
const { sanitizeThermal } = require('./escpos.cjs');
const { unixNow } = require('./utils.cjs');

let winSpool = null;
let winSpoolTried = false;

function getWinSpool() {
  if (process.platform !== 'win32') return null;
  if (winSpoolTried) return winSpool;
  winSpoolTried = true;
  try {
    const koffi = require('koffi');
    const lib = koffi.load('winspool.drv');
    const DOC_INFO_1W = koffi.struct('DOC_INFO_1W', {
      pDocName: 'const char16_t *',
      pOutputFile: 'const char16_t *',
      pDatatype: 'const char16_t *',
    });
    const OpenPrinterW = lib.func('int __stdcall OpenPrinterW(const char16_t *pPrinterName, _Out_ void **phPrinter, void *pDefault)');
    const ClosePrinter = lib.func('int __stdcall ClosePrinter(void *hPrinter)');
    const StartDocPrinterW = lib.func('uint32 __stdcall StartDocPrinterW(void *hPrinter, uint32 Level, DOC_INFO_1W *pDocInfo)');
    const EndDocPrinter = lib.func('int __stdcall EndDocPrinter(void *hPrinter)');
    const StartPagePrinter = lib.func('int __stdcall StartPagePrinter(void *hPrinter)');
    const EndPagePrinter = lib.func('int __stdcall EndPagePrinter(void *hPrinter)');
    const WritePrinter = lib.func('int __stdcall WritePrinter(void *hPrinter, const uint8 *pBuf, uint32 cbBuf, _Out_ uint32 *pcWritten)');

    winSpool = {
      OpenPrinterW,
      ClosePrinter,
      StartDocPrinterW,
      EndDocPrinter,
      StartPagePrinter,
      EndPagePrinter,
      WritePrinter,
    };
  } catch (err) {
    console.warn('winspool.drv koffi binding unavailable:', err && err.message ? err.message : err);
    winSpool = null;
  }
  return winSpool;
}

function buildEscposBytes(text, openDrawer = false) {
  const chunks = [
    Buffer.from([0x1b, 0x40]),
    Buffer.from(sanitizeThermal(text), 'ascii'),
    Buffer.from('\n\n\n', 'ascii'),
    Buffer.from([0x1d, 0x56, 0x00]),
  ];
  if (openDrawer) {
    chunks.push(Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]));
  }
  return Buffer.concat(chunks);
}

function sendTcp9100(host, port, bytes) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(3000);
    socket.once('timeout', () => done(new Error(`Printer ${host}:${port} timed out`)));
    socket.once('error', (err) => done(new Error(`Printer ${host}:${port} unreachable: ${err.message}`)));
    socket.connect(Number(port) || 9100, host, () => {
      socket.write(bytes, (err) => {
        if (err) return done(new Error(`Write failed to ${host}:${port}: ${err.message}`));
        socket.end(() => done(null));
      });
    });
  });
}

function sendWindowsRaw(printerName, bytes) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_RAW printing is only supported on Windows.');
  }
  const api = getWinSpool();
  if (!api) {
    throw new Error('Windows print spooler interface is unavailable.');
  }
  const handleOut = [null];
  if (!api.OpenPrinterW(String(printerName), handleOut, null) || !handleOut[0]) {
    throw new Error(`Could not open Windows printer '${printerName}'. Check exact printer name.`);
  }
  const handle = handleOut[0];
  try {
    const docId = api.StartDocPrinterW(handle, 1, {
      pDocName: 'Rasava Orbit',
      pOutputFile: null,
      pDatatype: 'RAW',
    });
    if (!docId) {
      throw new Error(`StartDocPrinterW failed for '${printerName}'.`);
    }
    try {
      if (!api.StartPagePrinter(handle)) {
        throw new Error(`StartPagePrinter failed for '${printerName}'.`);
      }
      const writtenOut = [0];
      const ok = api.WritePrinter(handle, bytes, bytes.length, writtenOut);
      api.EndPagePrinter(handle);
      if (!ok || writtenOut[0] < bytes.length) {
        throw new Error(`Incomplete RAW write to '${printerName}' (${writtenOut[0]}/${bytes.length} bytes).`);
      }
    } finally {
      api.EndDocPrinter(handle);
    }
  } finally {
    api.ClosePrinter(handle);
  }
}

function listWindowsPrinters() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        resolve(
          String(stdout)
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        );
      },
    );
  });
}

function resolveBytes(text, rawBytesB64, isDrawer, opensCashDrawer) {
  if (rawBytesB64) {
    try {
      const raw = Buffer.from(rawBytesB64, 'base64');
      if (isDrawer) {
        let hasPulse = false;
        for (let i = 0; i < raw.length - 1; i += 1) {
          if (raw[i] === 0x1b && raw[i + 1] === 0x70) {
            hasPulse = true;
            break;
          }
        }
        if (!hasPulse) {
          return Buffer.concat([raw, Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa])]);
        }
      }
      return raw;
    } catch {
      // fall through to text build
    }
  }
  return buildEscposBytes(text, isDrawer || opensCashDrawer);
}

async function trySend(printer, text, rawBytesB64, isDrawer) {
  switch (printer.connection_type) {
    case 'TCP_9100': {
      const host = String(printer.address || '').trim();
      if (!host) throw new Error('Printer IP/hostname is empty.');
      const bytes = resolveBytes(text, rawBytesB64, isDrawer, printer.opens_cash_drawer);
      await sendTcp9100(host, printer.port, bytes);
      return;
    }
    case 'WINDOWS_RAW': {
      const name = String(printer.address || '').trim();
      if (!name) throw new Error('Windows printer name is empty.');
      const bytes = resolveBytes(text, rawBytesB64, isDrawer, printer.opens_cash_drawer);
      sendWindowsRaw(name, bytes);
      return;
    }
    case 'VIRTUAL':
      console.info(`[VIRTUAL printer] accepted job (${String(text || '').length} chars)`);
      return;
    default:
      throw new Error(`Unsupported printer connection type '${printer.connection_type}'.`);
  }
}

function startPrintWorker(state) {
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const jobs = state.db.claimPendingPrintJobs(10);
      for (const job of jobs) {
        if (stopped) break;
        const isDrawer = job.job_type === 'DRAWER';
        const primary = job.printer_id ? state.db.getPrinter(job.printer_id) : null;
        const fallback = primary && primary.fallback_printer_id ? state.db.getPrinter(primary.fallback_printer_id) : null;
        let ok = false;
        let errMsg = null;
        if (!primary) {
          errMsg = 'No active printer configured for this job type.';
        } else {
          try {
            await trySend(primary, job.payload_text, job.raw_bytes_b64, isDrawer);
            ok = true;
          } catch (primaryErr) {
            if (fallback) {
              console.warn(`primary printer failed (${primaryErr.message}); trying fallback`);
              try {
                await trySend(fallback, job.payload_text, job.raw_bytes_b64, isDrawer);
                ok = true;
              } catch (fbErr) {
                errMsg = fbErr.message || String(fbErr);
              }
            } else {
              errMsg = primaryErr.message || String(primaryErr);
            }
          }
        }
        state.db.markPrintJobResult(job.id, ok, errMsg, unixNow());
        state.emitLocal('PRINT_QUEUE_UPDATED');
      }
    } catch (err) {
      console.warn('print worker tick error:', err && err.message ? err.message : err);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, 2000);
        if (timer.unref) timer.unref();
      }
    }
  };

  timer = setTimeout(tick, 500);
  if (timer.unref) timer.unref();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = {
  buildEscposBytes,
  listWindowsPrinters,
  startPrintWorker,
};
