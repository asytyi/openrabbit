import { readServerConfig } from './server/config.js';
import { GitHubApp } from './server/github-app.js';
import { ReviewQueue } from './server/queue.js';
import { createWebhookServer } from './server/webhook.js';
import { createJobProcessor, runWorker } from './server/worker.js';

function start(): void {
  const config = readServerConfig(process.env);
  const queue = new ReviewQueue(config.databasePath);
  const app = new GitHubApp(config.appId, config.appKey);
  const stopping = new AbortController();
  const server = createWebhookServer({ ...config, enqueue: (job) => queue.enqueue(job) });
  const worker = runWorker(queue, createJobProcessor(app, config), stopping.signal, config.reviewTimeoutMs);

  function stop(): void {
    if (stopping.signal.aborted) return;
    stopping.abort();
    server.close(() => {
      void worker.finally(() => queue.close()).catch(() => { process.exitCode = 1; });
    });
  }

  worker.catch(() => {
    process.exitCode = 1;
    console.error('The OpenRabbit queue worker stopped unexpectedly.');
    stop();
  });
  server.once('error', () => {
    process.exitCode = 1;
    console.error('Unable to listen for OpenRabbit webhooks.');
    stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(config.port, () => console.info(`OpenRabbit is listening on port ${config.port}.`));
}

try {
  start();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to start OpenRabbit.');
  process.exitCode = 1;
}
