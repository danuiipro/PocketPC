import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomInt } from 'node:crypto';

// Use the canonical absolute directory returned by the filesystem, including
// when the runner's temporary path contains a Windows short-name alias.
export async function fixtureDirectory(prefix) {
  return realpath(await mkdtemp(join(await realpath(tmpdir()), prefix)));
}

// Port 0 may assign an HTTP-blocked service port (e.g. 6668) on Windows.
// Probe a high loopback port instead; retry occupied/reserved ports.
export async function fixturePort() {
  for(let attempt=0;attempt<30;attempt++){
    const port=randomInt(20000,60000),probe=createServer();
    try{
      await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(port,'127.0.0.1',resolve)});
      await new Promise((resolve,reject)=>probe.close(error=>error?reject(error):resolve()));
      return port;
    }catch(error){if(!['EADDRINUSE','EACCES'].includes(error.code))throw error}
  }
  throw Error('No available fixture loopback port.');
}
