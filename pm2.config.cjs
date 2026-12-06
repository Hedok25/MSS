module.exports = {
  apps: [
    {
      name: 'mss',
      script: 'dist/entry.js',
      instances: 1,
      exec_mode: 'fork',
      // Suppress the `punycode` DEP0040 deprecation noise from transitive deps.
      node_args: '--no-deprecation',
      cwd: __dirname,
      max_memory_restart: '1500M',
      env: {
        NODE_ENV: 'production',
      },
      // Amvera runs a single process; do NOT scale horizontally — PG/SQLite/queue
      // assume a single writer.
      shutdown_with_message: false,
      kill_timeout: 30000,
      listen_timeout: 10000,
      exp_backoff_restart_delay: 1000,
      // Graceful shutdown handled inside the app via SIGINT/SIGTERM.
    },
  ],
};
