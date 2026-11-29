// our tool writes a clean packet stream to stdout, however ember-zli
// uses winston for logging, which pollutes stdout with log messages.
// to avoid that, we patch winston used by ember-zli to either use a
// null transport / logger or write to stderr for verbose logging.
import { createRequire } from 'node:module';

// resolve ember-zli's main file from *this* module
const requireHere = createRequire(import.meta.url);
const emberZliPath = requireHere.resolve('ember-zli');

// require from ember-zli's location
const requireFromEmberZli = createRequire(emberZliPath);
const winston = requireFromEmberZli('winston');

let emberConsole;
export function setEmberLogLevel(logger, level) {
  emberConsole = logger.transports.find(transport => transport instanceof winston.transports.Console);
  emberConsole.level = level === 'warn' ? 'warning' : level;
}

// patch winston used by ember-zli
if (winston.transports.Console) {
  const ConsoleTransport = winston.transports.Console,
    originalLog = ConsoleTransport.prototype.log;
  ConsoleTransport.prototype.log = function(info, cb) {
    if (this !== emberConsole) {
      typeof cb === 'function' && cb();
      return;
    }

    this.forceConsole = true; // force to use _consoleLog instead of console._stdout
    this._consoleLog = this._consoleError; // redirect to stderr
    originalLog.call(this, info, cb);
  };
}

if (winston.transports.File) {
  const FileTransport = winston.transports.File;
  FileTransport.prototype.log = function(info, cb) {
      typeof cb === 'function' && cb();
  };
}
