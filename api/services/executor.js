const { SimpleExecutor, LANGUAGES } = require('./containerPool');

const EXECUTION_LIMITS = {
  timeout_ms: 30000,        // container is killed at this deadline
  watchdog_ms: 40000,       // outer safety net (container kill should land first)
  max_output_size: 1024 * 1024
};

class Executor {
  constructor() {
    this.executor = new SimpleExecutor();
  }

  async execute(language, code, stdin = '', args = [], opts = {}) {
    const startTime = Date.now();

    if (!LANGUAGES[language]) {
      return {
        language,
        stdout: '',
        stderr: `Unsupported language: ${language}`,
        exitCode: 1,
        executionTime: 0,
        error: `Unsupported language: ${language}`
      };
    }

    try {
      const result = await Promise.race([
        this.executor.execute(language, code, stdin, args, EXECUTION_LIMITS.timeout_ms, opts),
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('Execution watchdog fired')),
                               EXECUTION_LIMITS.watchdog_ms);
          if (t.unref) t.unref();
        })
      ]);

      return {
        language,
        stdout: (result.stdout || '').slice(0, EXECUTION_LIMITS.max_output_size),
        stderr: (result.stderr || '').slice(0, EXECUTION_LIMITS.max_output_size),
        exitCode: result.exitCode,
        executionTime: result.executionTime || (Date.now() - startTime),
        timedOut: !!result.timedOut,
        error: null
      };
    } catch (err) {
      return {
        language,
        stdout: '',
        stderr: err.message,
        exitCode: 1,
        executionTime: Date.now() - startTime,
        timedOut: true,
        error: err.message
      };
    }
  }

  getStats() {
    return this.executor.getStats();
  }

  async shutdown() {
    await this.executor.shutdown();
  }
}

module.exports = { Executor, LANGUAGES, EXECUTION_LIMITS };