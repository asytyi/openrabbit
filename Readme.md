# OpenRabbit

![version](https://img.shields.io/badge/version-v0.0.6-orange)

OpenRabbit проводит ревью pull request через OpenAI-совместимый API. Серверный режим подключается один раз ко всей организации GitHub через частную GitHub App. Отдельные workflow-файлы в подключаемых репозиториях не требуются.

## Как запускается ревью

- При открытии PR из ветки того же репозитория OpenRabbit проверяет имя целевой ветки. Поддерживаются черновики. По умолчанию достаточно совпадения с `review*` или `master*`.
- Чтобы повторить проверку актуального diff, оставьте новый комментарий `/review` во вкладке **Conversation** открытого PR. Команда доступна пользователям с правом записи в репозиторий или выше. Для неё действуют те же маски. В серверном режиме OpenRabbit обновляет свою первую сводку в PR, убирает из неё исправленные замечания и добавляет треды для новых проблем. Предыдущие обсуждения остаются в PR.
- В серверном режиме OpenRabbit подтверждает начало ревью временным комментарием во вкладке **Conversation**. Для большого diff в нём отображается текущая группа файлов. Перед публикацией или обновлением сводки OpenRabbit удаляет комментарий.
- В серверном режиме можно ответить прямо под замечанием OpenRabbit во вкладке **Files changed**. Бот прочитает тред и актуальный diff файла и ответит там же. Для ответа команда не нужна.
- По умолчанию OpenRabbit использует RouterAI и модель `moonshotai/kimi-k2.7-code`. Модель получает diff, заголовок и описание PR, а также данные связанных issues. Результат публикуется в GitHub от имени приложения как сводка на русском и замечания к строкам. Ревью не блокирует слияние.

## Настройка GitHub App

1. Зарегистрируйте частную GitHub App от имени организации. Укажите адрес сервиса с путём `/webhooks/github`, включите webhook и задайте секрет для проверки подписи.
2. В **Permissions & events** выдайте разрешения репозитория **Pull requests** на чтение и запись, **Contents** и **Issues** на чтение. Подпишитесь на события **Pull request**, **Issue comment** и **Pull request review comment**.
3. Создайте приватный ключ приложения. Запустите сервис с его ID, ключом, секретом webhook и ключом LLM.
4. Установите приложение в организации с областью **All repositories**. Эта установка покрывает текущие и будущие репозитории.

[Регистрация GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) · [Установка приложения](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)

## Настройки сервера

| Переменная | Значение |
| --- | --- |
| `GITHUB_ORGANIZATION` | Имя GitHub-организации, например `my-org`. Обязательно. |
| `GITHUB_APP_ID` | Числовой ID GitHub App. Обязательно. |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Путь к приватному PEM-ключу приложения. Вместо файла можно задать ключ в `GITHUB_APP_PRIVATE_KEY`. |
| `GITHUB_WEBHOOK_SECRET` | Секрет webhook из настроек GitHub App. Можно прочитать из файла через `GITHUB_WEBHOOK_SECRET_FILE`. |
| `LLM_API_KEY` | Ключ API модели. Можно прочитать из файла через `LLM_API_KEY_FILE`. |
| `OPENRABBIT_BRANCH_PATTERNS` | Маски целевой ветки через запятую. По умолчанию `review*,master*`. |
| `OPENRABBIT_REVIEW_TIMEOUT_SECONDS` | Общий таймаут одной попытки ревью в секундах. Целое число от `1` до `2147483`. По умолчанию `1800` (30 минут). |
| `LLM_API_URL` | Базовый HTTPS-адрес API. По умолчанию `https://routerai.ru/api/v1`. |
| `LLM_MODEL` | ID модели. По умолчанию `moonshotai/kimi-k2.7-code`. |
| `PORT` | HTTP-порт сервиса. По умолчанию `3000`. |
| `OPENRABBIT_DATABASE` | Путь к SQLite. По умолчанию `data/openrabbit.sqlite` при запуске напрямую и `/data/openrabbit.sqlite` в контейнере. |

`*` совпадает с символами внутри одного сегмента имени ветки. Например, `review*` подходит для `review-test`. Для вложенных имён вроде `review/team/demo` добавьте `review/**`.

## Развёртывание

Запустите сервис за HTTPS-прокси. Прокси должен передавать `POST /webhooks/github` и `GET /healthz` на порт сервиса с сохранением исходного тела и заголовков webhook.

### Docker

В примере файл `/etc/openrabbit/server.env` содержит переменные окружения, а PEM-ключ расположен в `/etc/openrabbit/app.pem`. Выдайте пользователю контейнера `node` право чтения PEM-файла.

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

Сохраняйте том `openrabbit-data` при обновлении контейнера. В нём хранится очередь и учёт обработанных запросов.

### Обновление на VPS через Docker Compose

Для [установки с Traefik](deployment/openrabbit-deployment.md) выполните на VPS команды из каталога `/opt/openrabbit`. Клон репозитория находится в `/opt/openrabbit/src`.

```bash
cd /opt/openrabbit && git -C src status --short --branch
```

Для текущей ветки проекта ожидается `## main...origin/main`. Если ниже есть изменённые или новые файлы, сначала разберитесь с локальными правками. Если клон ещё на `codex/openrabbit-server`, [переведите его на `main`](deployment/openrabbit-deployment.md#перевод-работающей-установки-на-main).

```bash
cd /opt/openrabbit &&
  git -C src pull --ff-only &&
  docker compose config --quiet &&
  docker compose up -d --build --no-deps openrabbit
```

`git pull --ff-only` подтягивает коммиты из отслеживаемой ветки. Если история разошлась, цепочка остановится до пересборки. Compose обновляет контейнер OpenRabbit в существующем проекте и сохраняет том `openrabbit-data` с очередью SQLite.

Дождитесь статуса `healthy` и проверьте, что HTTPS-эндпоинт вернул `ok`.

```bash
cd /opt/openrabbit && git -C src log -1 --oneline && docker compose ps openrabbit
curl -fsS https://rabbit.avocadotest.ru/healthz
```

### Node.js 24

Задайте переменные окружения из таблицы и выполните команды в каталоге проекта.

```bash
npm ci
npm run build
npm start
```

### Проверка установки

1. Убедитесь, что `GET /healthz` возвращает `200`, а GitHub показывает успешную доставку webhook.
2. Откройте PR из ветки того же репозитория, например в `review-test`. Проверьте появление ревью от приложения.
3. Оставьте `/review` в этом PR и проверьте, что первая сводка обновилась, а треды с замечаниями сохранились. PR в ветку вне масок пропускается.

Сервис сохраняет принятые задания до вызова LLM, повторяет временные ошибки API и после исчерпания попыток оставляет одно уведомление в PR. Повторная доставка одного события не создаёт дубликат ревью. Если GitHub не смог доставить событие во время простоя, повторите доставку из истории webhook приложения. [Документация GitHub о повторной доставке](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

## Запуск через GitHub Actions и CLI

Репозиторий также содержит [GitHub Action](action.yml) и [workflow для собственного репозитория OpenRabbit](.github/workflows/pr-review.yml). Workflow использует маску `review*` и секрет Actions `LLM_API_KEY`. Для PR с конфликтом слияния в этом режиме используйте `/review`.

Для разового ревью через CLI соберите проект и задайте переменные `GITHUB_TOKEN` и `LLM_API_KEY`.

```bash
node dist/cli.js --owner=my-org --repo=my-repo --pull-number=123 \
  --llm-api-url=https://routerai.ru/api/v1 \
  --llm-model=moonshotai/kimi-k2.7-code --review-language=ru
```

## Тесты

```bash
npm test
npm run test:server
```

Серверные тесты используют Node.js 24 и проверяют webhook, очередь, авторизацию GitHub App и публикацию ревью с тестовыми ответами GitHub и LLM.

## Лицензия

[Apache License 2.0](LICENSE).
