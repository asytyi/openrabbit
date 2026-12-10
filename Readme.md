

<h1 align="center">OpenRabbit</h1>

<p align="center">
  free, open-source, self-hosted GitHub PR reviewer that replaces third party reviewing tools. 
</p>

<p align="center">
  <b>:copilot:</b> <a href="https://github.com/Aledon8/OpenLeukemia/pull/12"><b>See Example PR</b></a><br>
  <b>✦</b> <a href="https://aryan.my/posts/open-rabbit"><b>Must read article on openrabbit</b></a><br>
  <sub></sub>
</p>

---



<p align="center">
  <i>Thanks to the contributors and maintainers for making OpenRabbit possible.</i>
</p>
<!--
<p align="center">
  <a href="https://github.com/aryan6673/openrabbit/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=aryan6673/openrabbit" />
  </a>
</p>
-->

## Overview

OpenRabbit is an open-source GitHub pull request reviewer. It analyzes PR diffs with a model at one OpenAI-compatible endpoint and posts a summary and inline findings. Reviews can be written in English or Russian. Findings that call for a code change include a copyable prompt for an AI coding agent.

---

## Organization-wide server mode

Install one private GitHub App on the organization with **All repositories** to cover current and future repositories. OpenRabbit receives events at one HTTPS webhook and publishes comment-only reviews as the app. Repository onboarding uses the app installation and requires zero per-repository workflow files.

The server reviews newly opened same-repository PRs, including drafts, into `review*` or `master*`. The `*` wildcard stays within a branch segment. Use `**` for nested branch names. Members with write access or higher can request another review by posting `/review` as a new comment in an eligible open PR. RouterAI with `moonshotai/kimi-k2.7-code` is the default, with a Russian summary and inline findings.

### Register and configure the GitHub App

1. Register a **private** GitHub App owned by the organization. Set the webhook URL to the HTTPS deployment URL with `/webhooks/github`, and set a webhook secret. Use `application/json` for webhook deliveries.
2. Set repository permissions to **Pull requests** read and write, **Contents** read, and **Issues** read. Select the **Pull request** and **Issue comment** events. GitHub supplies **Metadata** read access.
3. Generate an app private key, configure the service below, then install the app with **All repositories**. Repository access is checked again for each job and GitHub issues a token scoped to that repository.

See [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [Installing your own GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app), and [Webhook delivery guidance](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks).

### Run the service

| Environment variable | Purpose |
| --- | --- |
| `GITHUB_ORGANIZATION` | Required GitHub organization login. |
| `GITHUB_APP_ID` | Required numeric app ID. |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Path to the app's PEM private key. `GITHUB_APP_PRIVATE_KEY` accepts the PEM directly. |
| `GITHUB_WEBHOOK_SECRET` | Required webhook secret. `GITHUB_WEBHOOK_SECRET_FILE` accepts a file path instead. |
| `LLM_API_KEY` | Required LLM API key. `LLM_API_KEY_FILE` accepts a file path instead. |
| `OPENRABBIT_BRANCH_PATTERNS` | Comma-separated base branch patterns. Defaults to `review*,master*`. |
| `LLM_API_URL`, `LLM_MODEL` | Override the RouterAI URL and model. The endpoint must use HTTPS. |
| `PORT`, `OPENRABBIT_DATABASE` | HTTP port and SQLite path. Defaults to `3000` and `data/openrabbit.sqlite` locally. |

Run `npm ci`, `npm run build`, and `npm start` with Node.js 24. Alternatively, build the Docker image and run it behind a TLS reverse proxy. The example uses an environment file outside the repository and a read-only PEM mount. Make the PEM readable by the container's `node` user.

```bash
docker build -t openrabbit-server .
docker volume create openrabbit-data
docker run -d --name openrabbit --restart unless-stopped \
  --env-file /etc/openrabbit/server.env \
  -e GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/openrabbit-app.pem \
  --mount type=bind,source=/etc/openrabbit/app.pem,target=/run/secrets/openrabbit-app.pem,readonly \
  --mount source=openrabbit-data,target=/data \
  -p 127.0.0.1:3000:3000 openrabbit-server
```

Route `POST /webhooks/github` and `GET /healthz` to the server. Keep the SQLite volume across container restarts. The service validates the webhook signature, persists each accepted job, retries transient API failures, and posts one brief PR notice if a review ultimately fails. It keeps a record of each event's disposition to avoid duplicate reviews. The model receives PR changes, PR metadata, and the linked issue context used by the reviewer.

GitHub retains failed webhook deliveries for redelivery after an outage. Use the app's webhook delivery history to redeliver events that missed the server. [Handling failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

Run `npm run test:server` with Node.js 24 to verify webhook admission, queue recovery, and review publication against local API fixtures.

---

## GitHub Actions quickstart with RouterAI

In your repository, go to **Settings → Secrets and variables → Actions** and create a repository secret named `LLM_API_KEY` with your RouterAI API key. Save the workflow below as `.github/workflows/pr-review.yml`. It uses `moonshotai/kimi-k2.7-code` to review pull requests in Russian.

```yaml
name: OpenRabbit Reviewer

on:
  pull_request_target:
    types: [opened, reopened, edited, synchronize]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: OpenRabbit
        uses: asytyi/openrabbit@main
        with:
          github_token: ${{ secrets.GITHUB_TOKEN }}
          llm_api_key: ${{ secrets.LLM_API_KEY }}
          llm_api_url: https://routerai.ru/api/v1
          llm_model: moonshotai/kimi-k2.7-code
          review_language: ru
          review_mode: both
          tone_mode: balanced
```

---

## Scoped reviews and `/review`

The workflow in this repository automatically reviews newly opened PRs from the same repository into branches matching `review*`, such as `review` or `review-test`. To review the current diff again, add a new comment containing exactly `/review` in the open PR's Conversation tab. Repository members with write access or higher can run the command. Each run publishes a separate GitHub review with comments and a summary.

GitHub skips automatic `pull_request` workflows when the PR has a merge conflict. Use `/review` in that case. The workflow loads the reviewer from the repository's default branch.

Edit the `review-branch-pattern` anchor in `.github/workflows/pr-review.yml` to change the pattern for both triggers. The scoped workflow accepts an exact branch name, `*` for characters within one path segment, or `**` to include `/`. Keep the workflow on the default branch for the comment command. Optionally set the `LLM_API_URL` and `LLM_MODEL` Actions variables to override the RouterAI defaults. Set the `LLM_API_KEY` Actions secret for either trigger.

---

## The Open Source Fight

**OpenRabbit is a stand for [Open Source Ethics](https://www.openresourcelibrary.com/concepts/ethics/).**

OpenRabbit remove risks by shifting the power back to the developer. By running client-side in your own CI/CD, you maintain **total data sovereignty**. We believe you shouldn't have to trade your project's security for AI productivity.

---

## Features

- **Fixes the "Context Blindness" Problem**  
  Most AI reviewers act like your code exists in isolation, which is kinda dumb. OpenRabbit actually tries to understand the whole project:  
  - **Two-Stage File Fetch**: If it feels like it’s missing context, it can pull in extra files instead of just judging the diff blindly.  
  - **Linked Issue Awareness**: It reads linked GitHub issues so it knows what the code is *supposed* to do, not just if it compiles.

- **"Socratic Scaffold" (Basically a Mentor Mode)**  
  Instead of just dumping the answer, it acts like a mentor and asks questions so you figure stuff out yourself. It explains *why* something is wrong or risky, not just *what* is wrong. It only gives direct fixes when it’s something simple or obvious.

- **"Performance & Scalability Expert"**  
  This one is for serious code. It checks for things like race conditions, memory leaks, and slow logic (like O(n²)). It also makes sure you’re not ignoring caching or rewriting stuff that already exists. Basically, it asks: “Will this still work if traffic becomes 10x?”

- **"Security Auditor" (Catches Real Issues, Not Fake Ones)**  
  It ignores the PR description at first so it doesn’t get biased and just looks at the code. Then it checks for real problems like SQL injection, XSS, or broken auth. It also calls out fake “security improvements” where someone removes checks but claims things got safer.

- **No More "AI Slop"**  
  You know that polished but useless AI feedback? Yeah, this avoids that:  
  - **Suggestion Validation**: It checks if suggestions actually match your code before showing them.  
  - **Senior Engineer Voice**: It talks more like a real tech lead instead of nitpicking random naming stuff.

- **Stops "Vibe Coding" (DRIFT Detection)**  
  It flags when you change stuff that has nothing to do with the PR. Like random refactors or cleanup. It tells you to move that into a separate PR so things stay clean and easy to review.

---

## Endpoint and language settings

In the default `openai-compatible` mode, OpenRabbit appends `/chat/completions` to the base URL. For RouterAI, the resulting request is `POST https://routerai.ru/api/v1/chat/completions`. To switch services, set the base URL, model, and API key for the new service.

| GitHub Actions input | CLI flag | CLI environment variable | Value |
| --- | --- | --- | --- |
| `llm_api_url` | `--llm-api-url` | `LLM_API_URL` | Base URL, including the API version path if required. Defaults to `https://openrouter.ai/api/v1`. |
| `llm_model` | `--llm-model` | `LLM_MODEL` | Model ID accepted by the endpoint. Defaults to `openrouter/free`. |
| `llm_api_key` | `--llm-api-key` | `LLM_API_KEY` | API key for the configured service. Required. |
| `review_language` | `--review-language` | `REVIEW_LANGUAGE` | `en` (default) or `ru`. Applies to the summary, headings, inline findings, and agent prompts. |
| `llm_provider` | `--llm-provider` | `LLM_PROVIDER` | `openai-compatible` (default). `groq` and `openrouter` retain their legacy request behavior. |

When migrating a workflow that sets `OPENAI_BASE_URL` or `OPENROUTER_BASE_URL`, move the base URL to `with.llm_api_url` and omit `llm_provider` to select the default mode.

## Prompts for coding agents

Each finding that calls for a code change includes a copyable block with the repository-relative file path, line number in the PR head, problem, and required fix. An applicable GitHub suggestion appears alongside the prompt. If the finding cannot be anchored to a line, OpenRabbit includes the finding and its prompt in the review body. Clarification questions appear on their own.

**Промт для ИИ-агента**

```text
Место в коде: src/pagination.ts:42
Проблема: При нумерации страниц с 1 значение 0 даёт отрицательное смещение.
Исправление: Проверьте, что page — целое число не меньше 1, перед вычислением смещения.
```

---

## Review Modes

- `summary` posts the review summary.
- `inline` focuses on inline findings and keeps the review summary brief.
- `both` posts the full summary and inline findings. This is the default.

---

## Contributing

- Open an issue or PR  
- See `src/llm` for adding new provider adapters  

---

## License

Licensed under the MIT license.

---

![version](https://img.shields.io/badge/version-v0.0.2-orange)

<a href="https://www.producthunt.com/products/openrabbit?embed=true&amp;utm_source=badge-featured&amp;utm_medium=badge&amp;utm_campaign=badge-openrabbit" target="_blank" rel="noopener noreferrer"><img alt="OpenRabbit - Free, AI PR reviewer that runs entirely in GitHub Actions | Product Hunt" width="250" height="54" src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1165149&amp;theme=dark&amp;t=1781176965489"></a>
[![Open Rabbit - GitHub Marketplace](https://cdn.hackclub.com/019eb67a-89f3-7264-aa55-c697e4c45795/download.svg)](https://github.com/marketplace/actions/open-rabbit)
[![Featured on Awesome AI Tools](https://cdn.hackclub.com/019eb679-3515-7725-ae81-247779e87c88/download.svg)](https://github.com/eudk/awesome-ai-tools)


