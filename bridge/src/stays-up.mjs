// Commands meant to stay up (preview servers, watchers, tunnels, keeping the Mac
// awake) are not work in progress: their conversation would show as running for
// as long as they are open. Judged by what is run, not by words that happen to be
// in it: `2>/dev/null`, `git checkout dev` or `vite build` say nothing of the kind.
// What could be either (`node index.js`, `colima start`, `dotnet run`) is taken for
// work: it is shown as running until it ends, and a conversation never depends on
// this to ring, see `answered` in withBackground().

const set = (words) => new Set(words.split(/\s+/));
// Said before the command itself.
const BEFORE = /^(exec|nohup|time|env|sudo|npx|bunx|pnpx|uvx|pipx|command|builtin|do|then|else|if|while|until|!|&|setsid|corepack|\w+=.*)$/;
// Runs another command, given after options of its own.
const WRAPS = set('timeout gtimeout nice stdbuf arch script cross-env env-cmd dotenv dotenvx doppler op infisical direnv fnm volta mise asdf nvm conda mamba uv poetry pipenv pdm hatch bundle concurrently npm-run-all run-p caffeinate powershell pwsh cmd tmux screen sh bash zsh dash start-process wsl ssh');
// These say `dev` or `serve` about something else, or are over in a moment.
const ORDINARY = set('git gh glab grep rg ag ack sed awk find fd ls cat bat head less more echo printf cp mv rm mkdir rmdir ln touch chmod chown cd pushd curl wget sleep kill pkill killall lsof ps which type test [ [[ diff open code brew apt apt-get systemctl launchctl service supervisorctl aws gcloud az terraform ansible rsync scp jq sort wc tee xargs export source . claude codex agy gemini opencode aider xcodebuild psql mysql sqlite3 set wait read degit ninja cmake select-string nix pulumi helm vagrant');
// Options that only ask or check something, or hand the server over to the system.
const OVER_AT_ONCE = /^--(version|help|check-config|dry-run|no-watch|daemon|daemonize|fork|detach|print-secret|stop-when-empty)$/;
const PACKAGES = /^(npm|pnpm|yarn|bun)$/;
const INSTALLS = set('i install add remove rm uninstall ci up update upgrade link unlink info view ls list why audit outdated publish pack version deploy create init config cache store import patch dedupe prune login whoami test t build');
const RUNS_A_FILE = /^(node|nodejs|bun|deno|tsx|ts-node|ruby|perl|php|python[\d.]*|py|sh|bash|zsh|dash)$/;
const TAKES_VALUE = set('-r --require --import --loader --experimental-loader --env-file -W -X -F --filter -w --workspace --prefix -C --dir --cwd -p --project --package -f --file --config -c -e --env --environment --mode --with --from -n --name --branch --alias --port -pl');

const STAY = set('dev develop serve server servers start preview watch storybook devserver runserver livereload hot');
// `build:dev`, `render:preview` or `stop-server` makes or does something and is done; `docs:dev` stays up.
const DONE = /^(build|bundle|render|test|tests|e2e|lint|check|deploy|export|pack|package|compile|generate|codegen|seed|migrate|migrations?|stop|kill|restart|wait|ping|update|sync|backup|provision|setup|install|reset|clean|import|init|prisma|typecheck|format|once|ps|logs?|list|create|delete|add|pull|push|env|validate|fmt|reload|cache|deps|image|and|version|help|status|down)$/;
const SERVER = /^((.*[-_.])?serve(r)?|uvicorn|gunicorn|hypercorn|daphne|granian|nodemon|ts-node-dev|puma|rackup|sidekiq|browser-sync|ngrok|cloudflared|localtunnel|mongod|mysqld|postgres|nginx|caddy|watch|watchexec|entr|fswatch|chokidar|air|tensorboard|gradio|chainlit|litellm|jupyter-lab|jupyter-notebook|sphinx-autobuild|slidev|reveal-md|electronmon|ganache|anvil|elasticsearch|meilisearch|autossh|logcat|SimpleHTTPServer|http\.server)$/i;
// Words that say so wherever they stand among the first few.
const SAYS_SO = /^(boot[rR]un|quarkusDev|spring-boot:run|quarkus:dev|phx\.server|port-forward|listen|studio|logcat|horizon|queue:work|runserver|livereload|\w+:(start|serve)|server:run|start-api|start-dev)$/;
const TESTS = set('jest vitest mocha ava pytest playwright cypress');   // `vitest server` tests the server
const SHORT_WATCH = set('tsc webpack webpack-cli rollup babel swc tailwindcss rescript sass kubectl');
const RUNS_AN_APP = { flutter: 'run', streamlit: 'run', flask: 'run', fastapi: 'run', chainlit: 'run', tilt: 'up', overmind: 'start', mlflow: 'ui', serverless: 'offline', hardhat: 'node' };

// `start` is over at once for most tools (`colima start`, `pm2 start`), not for these.
const STARTS = set('react-native react-scripts craco expo next nuxt nuxi astro gatsby remix docusaurus nest farm electron-forge storybook foreman overmind surreal');
const HAS_PREVIEW = set('vite vinext vitepress quarto slidev nitro solid-start remotion');
// `wrangler pages dev`, `supabase functions serve`, `cargo tauri dev`.
const PART_OF = set('pages functions theme app hydrogen tauri leptos');

const nameOf = (word) => word.split(/[\\/]/).pop().replace(/(?!^)@[^@/]*$/, '').replace(/\.(cmd|exe|bat|ps1)$/i, '');

/** Whether the name of a script (`docs:dev`, `dev-server`) is one that stays up. */
function isScript(word) {
  const parts = word.split(/[:\-_.]/);
  return parts.at(-1) === 'watch' || !parts.some((part) => DONE.test(part)) && parts.some((part) => STAY.has(part.replace(/\d+$/, '')));
}

/** Whether a file that is run is a server: `shot_server.py`, `server/index.js`, `dev.mjs`, `bin/www`. */
function isServerFile(file) {
  const parts = file.split(/[\\/]/);
  const base = parts.pop();
  const words = base.replace(/\.(py|[cm]?[jt]sx?|rb|php|sh|ps1)$/i, '').toLowerCase().split(/[-_.]/);
  if (words.some((word) => DONE.test(word))) return false;
  if (/^(index|main|www|app)$/.test(words[0]) && /^(server|www|bin)$/.test(parts.at(-1))) return !parts.includes('test') && !parts.includes('tests');
  if (parts.some((part) => /^tests?$/.test(part))) return false;
  return words.some((word) => /^(serve|server|serving|proxy)\d*$/.test(word) || word.endsWith('服务'))
    || words.every((word) => /^(start|dev|app|web|api|all|local|client|frontend|backend)$/.test(word)) && /^(start|dev|app)$/.test(words.find((word) => /^(start|dev|app)$/.test(word)))
    || /\.[cm]?[jt]s$/.test(base) && words.includes('watch');   // a watch.sh waits for something and is done
}

/** The words that are not options or what belongs to one. */
function plain(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    if (TAKES_VALUE.has(words[i])) i += 1;
    else if (!/^-/.test(words[i])) out.push(words[i]);
  }
  return out;
}

function runs(words, depth = 0) {
  let at = 0;
  while (at < words.length && (BEFORE.test(words[at]) || at > 0 && /^-/.test(words[at]))) at += TAKES_VALUE.has(words[at]) ? 2 : 1;
  const program = words[at] ?? '';
  const name = nameOf(program).toLowerCase();
  const rest = words.slice(at + 1);
  if (!/^[\w@]/.test(name) || ORDINARY.has(name) || rest.some((word) => OVER_AT_ONCE.test(word))) return false;
  const past = rest.indexOf('--');
  const args = past < 0 ? rest : rest.slice(0, past);   // after it: for the script, not for what runs it
  const said = plain(args);

  if (name === 'caffeinate' && !said.some((word) => !/^\d+$/.test(word))) return true;
  if (name === 'ssh' || name === 'autossh') return args.some((word) => /^-\w*[NR]\w*$/.test(word));
  if (WRAPS.has(name) && depth < 4) {
    for (const [i, word] of rest.entries()) {
      if (i > 12) break;
      if (/\s/.test(word)) { if (staysUp(word, depth + 1)) return true; continue; }   // bash -c "…"
      if (RUNS_A_FILE.test(name) || /^-|^\d+$|=|^\.$/.test(word)) continue;
      if (/^(npm|pnpm|yarn|bun):/.test(word) && isScript(word.slice(word.indexOf(':') + 1))) return true;   // concurrently "npm:dev:*"
      if (ORDINARY.has(nameOf(word))) return false;
      if (runs(rest.slice(i), depth + 1)) return true;
    }
    if (!RUNS_A_FILE.test(name)) return false;
  }
  if (PACKAGES.test(name)) {
    if (rest.some((word) => /^--(hot|watch(All)?)$/.test(word))) return true;
    let [script, ...more] = said;
    if (script === 'workspace') [script, ...more] = more.slice(1);
    if (/^(run|run-script)$/.test(script)) return isScript(more[0] ?? '') || !DONE.test(more[0]) && runs(more, depth + 1);
    if (/^(exec|dlx|x)$/.test(script)) return runs(more.concat(args.filter((word) => /^-/.test(word))), depth + 1);
    if (!script || INSTALLS.has(script)) return false;
    return isScript(script) || name !== 'npm' && depth < 4 && runs(args.slice(args.indexOf(script)), depth + 1);
  }

  if (words.some((word) => /^--(watch(All)?|serve|servedir(=.*)?|hot|respawn|listen)$/.test(word)) && name !== 'docker') return true;
  if (SHORT_WATCH.has(name) && args.includes('-w')) return true;
  if (name === 'nginx') return !args.some((word) => /^-[tsvV]$/.test(word));
  if (name === 'ngrok') return said[0] !== 'config';
  if (name === 'cloudflared') return said.includes('run') || args.includes('--url');
  if (name === 'caddy') return /^(run|file-server|reverse-proxy)$/.test(said[0]);
  if (name === 'adb') return said[0] === 'logcat' && !args.includes('-d');
  if (name === 'symfony' && args.includes('-d')) return false;
  if (name === 'celery') return said.some((word) => /^(worker|beat|flower)$/.test(word));
  if (name === 'kubectl' && said[0] === 'proxy' || name === 'minikube' && said[0] === 'tunnel' || name === 'code' && said[0] === 'tunnel') return true;
  if (name === 'tail') return args.some((word) => /^-\w*f|^--follow/i.test(word));
  if (name === 'get-content') return args.some((word) => /^-wait$/i.test(word));
  if (name === 'log') return said[0] === 'stream';
  if (name === 'journalctl' || said.slice(0, 2).includes('logs')) return args.some((word) => /^(-\w*f\w*|--follow)$/.test(word));
  if (/^(docker|podman)(-compose)?$/.test(name)) {
    // With a port of its own and not sent to the background, it serves something.
    if (said[0] === 'run') return args.some((word) => /^(-p|--publish)$/.test(word)) && !args.some((word) => /^-\w*d\w*$/.test(word));
    if (!name.endsWith('compose') && said[0] !== 'compose') return false;
    return said.includes('watch') || said.includes('up') && !args.some((word) => /^(-d|--detach|--wait|--abort-on-container-exit|--exit-code-from.*)$/.test(word));
  }
  if (name === 'vite') return !said.some((word) => DONE.test(word) || word === 'optimize');
  if (SERVER.test(name) && !name.split(/[-_.]/).some((word) => DONE.test(word))) return true;
  if (Object.hasOwn(RUNS_AN_APP, name) && said.includes(RUNS_AN_APP[name])) return true;
  if (name === 'jupyter') return /^(lab|notebook|server)$/.test(said[0]) && !DONE.test(said[1]);
  if (name === 'rails') return /^s(erver)?$/.test(said[0]);
  if (TESTS.has(name)) return false;
  if (name === 'electron') return said[0] === '.';
  if (/^(make|just|task|nx|turbo|lerna|deno|composer|rake)$/.test(name)) {
    const targets = said.concat(args.map((word) => word.match(/^--targets?=(.+)/)?.[1]).filter(Boolean));
    return !targets.some((word) => DONE.test(word)) && targets.some((word) => word !== 'server' && word !== 'start' && isScript(word)) || name === 'deno' && /^(run|serve)$/.test(said[0]) && isServerFile(said[1] ?? '');
  }
  if (RUNS_A_FILE.test(name)) {
    if (said[0] === 'watch') return true;
    if (args.includes('--test') || args.includes('--check') || name === 'node' && args.includes('-c')) return false;
    if (name === 'php' && args.includes('-S')) return true;
    if (/^py/.test(name)) {
      if (rest.some((word) => /\bhttp\.server\b/.test(word))) return true;
      if (args.includes('-m')) return runs(args.slice(args.indexOf('-m') + 1), depth + 1);
    }
    return isServerFile(said[0] ?? '') || /^(serve|runserver(_plus)?|livereload|server:run|queue:work|schedule:work|reverb:start|horizon)$/.test(said[1]) || !/sh$/.test(name) && said[0] && args[args.indexOf(said[0]) + 1] === 'dev';
  }
  if (/[\\/]/.test(program) && (isServerFile(program) || /\.(sh|py|rb|[cm]?[jt]s)$/.test(program))) return isServerFile(program);
  // Any other tool: `wrangler pages dev`, `firebase serve`, `react-native start`.
  const [first = '', second = ''] = said[0] === 'run' ? said.slice(1) : said;
  if (/^(dev|develop|serve|watch)$/.test(first)) return true;
  if (DONE.test(first) || DONE.test(second)) return false;
  if (SAYS_SO.test(first) || SAYS_SO.test(second)) return true;
  if (first === 'start' || first === 'preview' || first === 'storybook') return STARTS.has(name) || first === 'preview' && HAS_PREVIEW.has(name);
  return first === 'server' && second !== 'start' || second === 'serve' || PART_OF.has(first) && /^(dev|watch)$/.test(second) || /:/.test(first) && isScript(first);
}

/** Splits a command line the way a shell would: [words, what ended them]. */
function* parts(text) {
  let words = [];
  let word = null;
  let quote = '';
  const push = () => { if (word !== null) words.push(word); word = null; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else word += c === '\\' && quote === '"' && /["\\$`]/.test(text[i + 1] ?? '') ? text[i += 1] : c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (/[ \t\r]/.test(c)) push();
    else if (/[;|\n(){}`]/.test(c) || c === '&' && !/[<>]/.test(text[i - 1] ?? '') && text[i + 1] !== '>') {
      push();
      const end = c === '&' && text[i + 1] === '&' ? '&&' : c;
      if (end === '&&') i += 1;
      if (words.length || end === '&') yield [words, end];
      words = [];
    } else word = (word ?? '') + c;
  }
  push();
  if (words.length) yield [words, ''];
}

/** Whether a command line leaves something open that is meant to stay up. */
export function staysUp(command, depth = 0) {
  const text = command.replace(/\\\r?\n/g, ' ').replace(/\$\(\([^()]*\)\)/g, '0').replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, '$3');   // what a file is given to read is not run
  let left = false;   // put in the background by the command itself: it only stays if that is waited for
  let other = false;
  for (const [words, end] of parts(text)) {
    if (words[0] === 'wait' && left) return true;
    if (!runs(words, depth)) { other ||= words.length > 0; continue; }
    if (end !== '&') return true;
    left = true;
    other = false;
  }
  return left && !other;
}
