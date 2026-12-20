import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { networkInterfaces } from 'node:os';
import { approvedPeers, endpointName, validateCertificate } from './network-policy.ts';
import { readFile, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, saveConfig, privateIpv4, overlayIpv4 } from './config.ts';
import { AuthStore } from './auth.ts';
import { Storage } from './storage.ts';
import { relayProfileMenu } from './relay-setup.ts';
import { relayProfilePath } from './relay-profile.ts';

const config = readConfig();
if (!config) throw new Error('Run ordinary PocketPC setup first.');
const auth = AuthStore.open();
if (!auth) throw new Error('Enroll an authenticator first: npm run auth -- enroll');
auth.close();
const rl = createInterface({ input: stdin, output: stdout });
const ask = async (text: string) => (await rl.question(text)).trim();
let storage: Storage | undefined;
try {
  // Network configuration is a local-only administrative operation.
  storage = new Storage(process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url)), new Map());
  const interfaces=new Map<string,string>();
  for(const [adapter,items] of Object.entries(networkInterfaces()))for(const item of items??[]){
    if(item.family==='IPv4'&&(item.address==='127.0.0.1'||privateIpv4(item.address)||overlayIpv4(item.address))&&!interfaces.has(item.address))
      interfaces.set(item.address,adapter);
  }
  const addresses=[...interfaces.keys()];
  console.log('Configure HTTPS on an existing trusted LAN or private network interface. This command does not create a VPN, configure a router or open firewall ports.');
  addresses.forEach((address, i) => console.log((i + 1) + '. ' + address+' - '+interfaces.get(address)+' ('+
    (address==='127.0.0.1'?'PC only':overlayIpv4(address)?'authorized private network candidate':'trusted LAN candidate')+')'));
  console.log('0. Configure or check the saved relay sender profile');
  const selection=await ask('Choose local interface number: '),choice=Number(selection);
  if(!selection)throw Error('Invalid interface.');
  if (!Number.isInteger(choice) || choice < 0 || choice > addresses.length) throw new Error('Invalid interface.');
  if(choice===0)await relayProfileMenu(ask,relayProfilePath(),true);
  else{
  const host = addresses[choice - 1];
  const name = (await ask('Hostname or IPv4 address present in your trusted certificate: ')).toLowerCase();
  if (!endpointName(name)) throw new Error('Invalid certificate name.');
  const inputPath = async (label: string) => {
    const value = (await ask(label)).replace(/^"(.*)"$/, '$1');
    if (!value) throw new Error('A certificate file is required.');
    const path = resolve(value);
    if (!(await lstat(path)).isFile()) throw new Error('Choose a PEM file.');
    return path;
  };
  const tlsCert = await inputPath('Certificate PEM path: ');
  const tlsKey = await inputPath('Private key PEM path: ');
  const cert = await readFile(tlsCert);
  const key = await readFile(tlsKey);
  validateCertificate(cert,key,name);
  const port = Number(await ask('HTTPS port [' + config.port + ']: ') || config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port.');
  const remote=overlayIpv4(host);
  let peers:string[]=[];
  if(remote){
    const input=await ask('Approved private-network device IPv4 addresses (comma separated): ');
    peers=approvedPeers(input.split(',').map(v=>v.trim()).filter(Boolean));
    if(!peers.length)throw new Error('At least one approved private-network device is required.');
    console.log('Only these direct peer addresses and the PC itself may connect. This is an additional restriction, not a replacement for authentication.');
  }
  console.log('Endpoint: https://' + name + ':' + port);
  console.log('Your phone must already trust the certificate and be able to reach this private interface. Do not ignore certificate warnings.');
  if ((await ask('Save this HTTPS configuration? [y/N]: ')).toLowerCase() !== 'y') console.log('Cancelled.');
  else {
    saveConfig({ ...config, host, port, tlsCert, tlsKey, tlsName: name, privateNetwork: remote, approvedPeers: peers });
    console.log('Saved. Restart PocketPC to use HTTPS.');
  }
  }
} finally { storage?.close(); rl.close(); }
