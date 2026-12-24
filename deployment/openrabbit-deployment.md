# OpenRabbit на сервере с n8n и Traefik

OpenRabbit работает в отдельном проекте Docker Compose в `/opt/openrabbit`. Исходный код находится в `/opt/openrabbit/src`. Существующий Traefik из `/home/n8n` принимает HTTPS на порту `443` и передаёт запросы OpenRabbit на порт `3000` внутри общей Docker-сети.

| Параметр | Значение |
| --- | --- |
| Хост OpenRabbit | [rabbit.avocadotest.ru](https://rabbit.avocadotest.ru/) |
| URL webhook | [https://rabbit.avocadotest.ru/webhooks/github](https://rabbit.avocadotest.ru/webhooks/github) |
| Проверка доступности | [https://rabbit.avocadotest.ru/healthz](https://rabbit.avocadotest.ru/healthz) |
| GitHub App | [AvocadoRabbit](https://github.com/organizations/lardc/settings/apps/avocadorabbit), организация `lardc` |
| Код | [asytyi/openrabbit](https://github.com/asytyi/openrabbit), ветка `main` |
| Маски целевой ветки | `review*`, `master*` |

## Первичная настройка

### 1. DNS и сеть Traefik

Направьте DNS-запись `rabbit.avocadotest.ru` на публичный IP сервера. Для TLS-проверки Let’s Encrypt должен подключаться к самому Traefik по TCP `443`. Compose использует существующие `websecure` и `mytlschallenge`. [Документация Traefik](https://doc.traefik.io/traefik/master/reference/install-configuration/tls/certificate-resolvers/acme/)

Узнайте имя Docker-сети работающего контейнера Traefik.

```bash
cd /home/n8n
docker inspect \
  --format '{{range $name, $network := .NetworkSettings.Networks}}{{println $name}}{{end}}' \
  "$(docker compose ps -q traefik)"
```

Если команда вернула несколько сетей, выберите сеть, которую хотите разделить с OpenRabbit. Далее используется её фактическое имя, например `n8n_default`. [Общие сети Docker Compose](https://docs.docker.com/compose/how-tos/networking/#use-an-existing-network)

### 2. Каталог проекта

Выполните на сервере от `root`.

```bash
install -d -o root -g root -m 0700 /opt/openrabbit/secrets
cd /opt/openrabbit
git clone --branch main --single-branch \
  https://github.com/asytyi/openrabbit.git src
umask 077
openssl rand -hex 32 > secrets/github-webhook-secret
```

Сохраните [docker-compose.yml](docker-compose.yml) в `/opt/openrabbit/docker-compose.yml`. Полная конфигурация приведена в конце инструкции.

### 3. GitHub App

Зарегистрируйте частную GitHub App в настройках организации `lardc`. Для уже созданной AvocadoRabbit проверьте параметры на [странице приложения](https://github.com/organizations/lardc/settings/apps/avocadorabbit).

| Параметр GitHub | Значение |
| --- | --- |
| Видимость | **Only on this account** |
| Webhook | **Active**, URL `https://rabbit.avocadotest.ru/webhooks/github` |
| Webhook secret | Значение из `/opt/openrabbit/secrets/github-webhook-secret` |
| Repository permissions | **Pull requests** — Read & write, **Contents** и **Issues** — Read-only |
| Subscribe to events | **Pull request**, **Issue comment** |

В **General** найдите числовой **App ID**. На [странице ключей AvocadoRabbit](https://github.com/organizations/lardc/settings/apps/avocadorabbit/key_pairs) выберите **New key** и скачайте PEM-файл. [Регистрация GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) · [Управление ключами](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)

Пример передачи ключа с Windows. Подставьте имя скачанного файла и адрес входа по SSH.

```powershell
scp "$env:USERPROFILE\Downloads\ИМЯ_ФАЙЛА.pem" root@IP_СЕРВЕРА:/root/openrabbit-app.pem
```

### 4. Переменные и секреты

Создайте `/opt/openrabbit/.env`. Замените `123456` на App ID и подставьте имя сети из первого шага.

```dotenv
GITHUB_ORGANIZATION=lardc
GITHUB_APP_ID=123456
TRAEFIK_NETWORK=n8n_default
OPENRABBIT_BRANCH_PATTERNS=review*,master*
```

OpenRabbit по умолчанию отводит 30 минут на каждую попытку ревью. Чтобы задать другой лимит, добавьте `OPENRABBIT_REVIEW_TIMEOUT_SECONDS` в `/opt/openrabbit/.env`. Например, `OPENRABBIT_REVIEW_TIMEOUT_SECONDS=2700` даёт 45 минут. Для существующей установки добавьте одноимённую строку из примера ниже в `services.openrabbit.environment` и пересоздайте контейнер.

На сервере выполните в Bash. Группа `1000` нужна для чтения файлов пользователем `node` внутри контейнера. [Файловые секреты Compose](https://docs.docker.com/reference/compose-file/container-spec/) · [Пользователь образа Node.js](https://github.com/nodejs/docker-node/blob/main/24/bookworm-slim/Dockerfile)

```bash
cd /opt/openrabbit
umask 077
install -o root -g 1000 -m 0440 /root/openrabbit-app.pem secrets/github-app.pem
openssl pkey -in secrets/github-app.pem -check -noout

read -rsp 'Ключ RouterAI: ' ROUTERAI_KEY
printf '\n'
printf '%s\n' "$ROUTERAI_KEY" > secrets/llm-api-key
unset ROUTERAI_KEY

chgrp 1000 secrets/github-webhook-secret secrets/llm-api-key
chmod 0440 secrets/github-webhook-secret secrets/llm-api-key
```

### 5. Первый запуск и проверка

```bash
cd /opt/openrabbit
docker compose config --quiet
docker compose up -d --build
docker compose ps openrabbit
```

Когда контейнер станет `healthy`, выполните `curl -fsS https://rabbit.avocadotest.ru/healthz`. Ожидается ответ `ok` через HTTPS с валидным сертификатом.

Установите AvocadoRabbit на организацию с охватом **All repositories**, чтобы подключить текущие и будущие репозитории. Откройте PR из ветки того же репозитория в `review-test` или `master-test`, дождитесь ревью, затем отправьте `/review` во вкладке **Conversation** от пользователя с правом записи. Должно появиться отдельное ревью. Доставки видны в настройках приложения в **Advanced → Recent deliveries**. [Установка GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app) · [История доставок](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)

## Перевод работающей установки на `main`

Серверный режим включён в `main`. Если уже запущенная установка собрана из `codex/openrabbit-server`, переключите существующий клон `/opt/openrabbit/src` на `main`. Выполняйте пересборку из того же каталога и с тем же именем Compose-проекта. Так сохраняются `docker-compose.yml`, `.env`, файлы в `secrets/` и том `openrabbit-data` с очередью SQLite. [PR №5](https://github.com/asytyi/openrabbit/pull/5) · [Пересоздание контейнера с сохранением томов](https://docs.docker.com/reference/cli/docker/compose/up/)

На сервере сначала проверьте, что в клоне нет локальных правок. При чистом клоне команда выведет только строку с именем ветки.

```bash
cd /opt/openrabbit
git -C src status --short --branch
```

Исходный клон создавался с `--single-branch`, поэтому сначала настройте получение `main` с `origin`. Затем переключите клон и пересоберите сервис.

```bash
cd /opt/openrabbit &&
  git -C src remote set-branches origin main &&
  git -C src fetch origin &&
  git -C src switch --guess main &&
  git -C src branch --set-upstream-to=origin/main main &&
  git -C src merge --ff-only origin/main &&
  test "$(git -C src rev-parse HEAD)" = "$(git -C src rev-parse origin/main)" &&
  docker compose config --quiet &&
  docker compose up -d --build --no-deps openrabbit
```

Если один из шагов завершится ошибкой, цепочка остановится на нём. После успешного запуска проверьте, что `git status` показывает `main...origin/main`, контейнер стал `healthy`, а HTTPS-проверка вернула `ok`. [Настройка отслеживаемых веток](https://git-scm.com/docs/git-remote#Documentation/git-remote.txt-emset-branchesem) · [Переключение ветки](https://git-scm.com/docs/git-switch)

```bash
git -C src status --short --branch
docker compose ps openrabbit
curl -fsS https://rabbit.avocadotest.ru/healthz
```

Чтобы проверить сохранение очереди, выполните эту команду до и после перехода. У контейнера должно быть одно и то же имя тома, смонтированного в `/data`.

```bash
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{println .Name}}{{end}}{{end}}' \
  "$(docker compose ps -q openrabbit)"
```

## Обновление контейнера после изменения кода

Выполняйте из `/opt/openrabbit` того же Compose-проекта. После перехода код подтягивается из `origin/main` в существующий клон `/opt/openrabbit/src`.

```bash
cd /opt/openrabbit
git -C src status --short --branch
git -C src pull --ff-only &&
  docker compose config --quiet &&
  docker compose up -d --build --no-deps openrabbit
```

`git pull --ff-only` подтягивает обновления отслеживаемой ветки. Если история разошлась, цепочка остановится до пересборки. `docker compose up` пересобирает OpenRabbit из обновлённого `src` и пересоздаёт его контейнер при изменении образа. Настройки и ключи остаются в каталоге проекта. SQLite-очередь сохраняется в именованном томе `openrabbit-data`. [Документация Git](https://git-scm.com/docs/git-pull) · [Обновление сервисов Compose](https://docs.docker.com/compose/how-tos/production/#deploying-changes)

После обновления дождитесь `healthy` и проверьте HTTPS.

```bash
git -C src log -1 --oneline
docker compose ps openrabbit
curl -fsS https://rabbit.avocadotest.ru/healthz
```

Для диагностики используйте журналы OpenRabbit и Traefik.

```bash
docker compose logs --tail=100 openrabbit
(cd /home/n8n && docker compose logs --tail=100 traefik)
```

## Смена LLM-модели через `.env` без пересборки

Для уже развёрнутой установки один раз добавьте строку в `services.openrabbit.environment` файла `/opt/openrabbit/docker-compose.yml`. В конфигурации ниже она уже есть.

```yaml
LLM_MODEL: "${LLM_MODEL:-}"
```

В `/opt/openrabbit/.env` укажите точный ID модели из RouterAI.

```dotenv
LLM_MODEL=provider/model-id
```

Если переменная отсутствует или пуста, OpenRabbit использует встроенную модель по умолчанию. Чтобы применить новое значение, пересоздайте только контейнер OpenRabbit из имеющегося образа. Compose сохранит том SQLite. [Команда `docker compose up`](https://docs.docker.com/reference/cli/docker/compose/up/)

```bash
cd /opt/openrabbit &&
  docker compose up -d --no-deps --no-build openrabbit &&
  docker compose exec -T openrabbit printenv LLM_MODEL
```

Для проверки нового значения в работе оставьте новый комментарий `/review` в подходящем открытом PR.

## Конфигурация Docker Compose

```yaml
services:
  openrabbit:
    build: ./src
    restart: unless-stopped
    environment:
      GITHUB_ORGANIZATION: "${GITHUB_ORGANIZATION:?Set GITHUB_ORGANIZATION in .env}"
      GITHUB_APP_ID: "${GITHUB_APP_ID:?Set GITHUB_APP_ID in .env}"
      GITHUB_APP_PRIVATE_KEY_FILE: /run/secrets/github-app-key
      GITHUB_WEBHOOK_SECRET_FILE: /run/secrets/github-webhook-secret
      LLM_API_KEY_FILE: /run/secrets/llm-api-key
      LLM_MODEL: "${LLM_MODEL:-}"
      OPENRABBIT_BRANCH_PATTERNS: "${OPENRABBIT_BRANCH_PATTERNS:-review*,master*}"
      OPENRABBIT_REVIEW_TIMEOUT_SECONDS: "${OPENRABBIT_REVIEW_TIMEOUT_SECONDS:-}"
      OPENRABBIT_DATABASE: /data/openrabbit.sqlite
      PORT: "3000"
    secrets:
      - github-app-key
      - github-webhook-secret
      - llm-api-key
    volumes:
      - openrabbit-data:/data
    networks:
      - traefik-proxy
    labels:
      traefik.enable: "true"
      traefik.docker.network: "${TRAEFIK_NETWORK:?Set TRAEFIK_NETWORK in .env}"
      traefik.http.routers.openrabbit.rule: "Host(`rabbit.avocadotest.ru`)"
      traefik.http.routers.openrabbit.entrypoints: websecure
      traefik.http.routers.openrabbit.tls: "true"
      traefik.http.routers.openrabbit.tls.certresolver: mytlschallenge
      traefik.http.routers.openrabbit.service: openrabbit
      traefik.http.services.openrabbit.loadbalancer.server.port: "3000"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 10s

networks:
  traefik-proxy:
    external: true
    name: "${TRAEFIK_NETWORK:?Set TRAEFIK_NETWORK in .env}"

volumes:
  openrabbit-data:

secrets:
  github-app-key:
    file: ./secrets/github-app.pem
  github-webhook-secret:
    file: ./secrets/github-webhook-secret
  llm-api-key:
    file: ./secrets/llm-api-key
```
