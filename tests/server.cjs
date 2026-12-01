const {execFileSync, spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtemp, rm} = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function startRitm(workspace) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ritm-test-'));
  const binary = process.env.RITM_TEST_BINARY || path.join(directory, process.platform === 'win32' ? 'ritm.exe' : 'ritm');
  let processHandle;

  async function close() {
    if (processHandle?.pid && processHandle.exitCode === null && processHandle.signalCode === null) {
      const exited = once(processHandle, 'exit');
      processHandle.kill();
      await exited;
    }
    await rm(directory, {recursive: true, force: true});
  }

  try {
    if (!process.env.RITM_TEST_BINARY) {
      execFileSync('go', ['build', '-buildvcs=false', '-o', binary, '.'], {cwd: path.join(__dirname, '..'), stdio: 'inherit'});
    }
    const dataFile = path.join(directory, 'state.json');
    let child;
    async function launch() {
      child = spawn(path.resolve(binary), [], {
        cwd: directory,
        env: {
          ...process.env,
          ADDR: '127.0.0.1:0',
          DATA_FILE: dataFile,
          RITM_WORKSPACE: workspace,
          APP_PASSWORD: '',
          PUBLIC_HOST: '',
          AI_PROVIDER: 'api',
          AI_BASE_URL: 'https://api.openai.com/v1',
          AI_API_KEY: '',
          AI_MODEL: '',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      processHandle = child;
      return new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error(`Ritm start timed out: ${output}`)), 15000);
        child.once('error', error => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', code => {
          clearTimeout(timer);
          reject(new Error(`Ritm exited with code ${code}: ${output}`));
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
          output += chunk;
          const address = output.match(/слушает (127\.0\.0\.1:\d+)/u)?.[1];
          if (address) {
            clearTimeout(timer);
            resolve(`http://${address}`);
          }
        });
      });
    }
    async function restart() {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
      return launch();
    }
    return {base: await launch(), restart, close};
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = {startRitm};
