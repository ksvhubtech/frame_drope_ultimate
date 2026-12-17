'use strict';

const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const providerDirectory = '/opt/bgutil-ytdlp-pot-provider/server';
const providerEntry = path.join(providerDirectory, 'build', 'main.js');
const children = new Set();
let stopping = false;

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: process.env,
    stdio: 'inherit'
  });
  children.add(child);
  child.once('error', error => {
    console.error('A required FrameDrop process failed to start:', error);
    shutdown(1);
  });
  child.once('exit', (code, signal) => {
    children.delete(child);
    if (!stopping) {
      console.error('A required FrameDrop process exited.', { code, signal });
      shutdown(code || 1);
    }
  });
  return child;
}

function canConnect(host, port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 750);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForProvider(provider) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (provider.exitCode !== null || provider.signalCode !== null) {
      throw new Error('The YouTube PO-token provider exited before it became ready.');
    }
    if (await canConnect('127.0.0.1', 4416)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('The YouTube PO-token provider did not open its private port 4416.');
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch {}
  }
  const force = setTimeout(() => {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
    process.exit(code);
  }, 5000);
  force.unref();
  if (children.size === 0) {
    clearTimeout(force);
    process.exit(code);
  }
  for (const child of [...children]) {
    child.once('exit', () => {
      if (children.size === 0) {
        clearTimeout(force);
        process.exit(code);
      }
    });
  }
}

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));

(async () => {
  if (process.env.FRAMEDROP_RENDER_MODE === '1') {
    console.log('Starting FrameDrop on Render without the local YouTube helper. YouTube may restrict requests from hosted servers.');
    start(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname });
    return;
  }

  const provider = start(process.execPath, [providerEntry, '--port', '4416', '--host', '127.0.0.1'], { cwd: providerDirectory });
  await waitForProvider(provider);
  console.log('YouTube PO-token provider is ready on 127.0.0.1:4416 (private).');

  start(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname });
})().catch(error => {
  console.error('FrameDrop startup failed:', error);
  shutdown(1);
});
