module.exports = {
  apps: [
    {
      name: 'expensesyncbot',
      script: './start.sh',
      cwd: '/var/www/ExpenseSyncBot',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'production',
        // node-cron schedules and date math use process-local time; the bot has always run in UTC.
        TZ: 'UTC',
        PATH: `/var/www/.bun/bin:${process.env.PATH}`,
      },
      error_file: '/var/www/ExpenseSyncBot/logs/error.log',
      out_file: '/var/www/ExpenseSyncBot/logs/out.log',
      // Explicit empty format clears a prior PM2 prefix during reload. Pino owns time.
      log_date_format: '',
      merge_logs: true,
      time: false,
      // Rotation and archives are managed by the host bot-log-retention service.
    },
    {
      name: 'bank-sync',
      script: '/var/www/.bun/bin/bun',
      args: '/var/www/ExpenseSyncBot/bank-sync.ts',
      cwd: '/var/www/ExpenseSyncBot',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        TZ: 'UTC',
        PATH: `/var/www/.bun/bin:${process.env.PATH}`,
      },
      error_file: '/var/www/ExpenseSyncBot/logs/bank-sync-error.log',
      out_file: '/var/www/ExpenseSyncBot/logs/bank-sync-out.log',
      // Explicit empty format clears a prior PM2 prefix during reload. Pino owns time.
      log_date_format: '',
      merge_logs: true,
      time: false,
    },
  ],
};
