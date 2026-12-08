# REST API

Префикс `/api/v1`. JSON применяется к запросам и ответам, за исключением multipart и потоков. После входа приватные маршруты требуют cookie `ls_session`. Для изменяющих запросов браузер отправляет свой `Origin`, а клиент добавляет `X-CSRF-Token` из `GET /auth/session`. Setup и вход требуют Origin. Для системного Share Target действует отдельная проверка навигации и та же обязательная сессия.

| Метод и путь                                                         | Назначение                                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| GET /health                                                          | Минимальное состояние сервера                                                                                   |
| GET /setup/status                                                    | Состояние первичной настройки и loopback                                                                        |
| POST /setup/initialize                                               | `{pin,name,deviceType,bootstrap?}`, создаёт PIN и первую сессию                                                 |
| POST /auth/login                                                     | `{pin,name,deviceType}`, возвращает идентификатор устройства, время истечения и CSRF                            |
| GET /auth/session, POST /auth/logout                                 | Текущая сессия и выход                                                                                          |
| POST /auth/change-pin                                                | `{pin,newPin}`, завершает остальные сессии                                                                      |
| GET /auth/sessions, DELETE /auth/sessions/:id, POST /auth/revoke-all | Список, отзыв и выход со всех устройств                                                                         |
| GET /items, GET /notes, GET /search                                  | `q,type,device,tag,from,to,pinned,favorite,visual,sort,limit,cursor`; ответ `{items,nextCursor}`                |
| POST /items, POST /notes                                             | `{type?,title?,content?,language?,uploads?,tags?,pinned?,favorite?}`; `Idempotency-Key` для безопасного повтора |
| GET/PATCH/DELETE /items/:id, /notes/:id                              | Чтение, изменение с `version` и удаление. PATCH принимает разрешённые поля, в том числе `tags,pinned,favorite`  |
| POST /items/bulk                                                     | `{ids,action,tag?}`; действия `delete,favorite,unfavorite,pin,unpin,tag`; результат по каждому ID               |
| POST /files/upload                                                   | multipart `file`, необязательный UUID в `X-Upload-ID`. Возвращает staging ID для `uploads`                      |
| DELETE /files/uploads/:id                                            | Отмена потока или удаление временной загрузки владельца сессии                                                  |
| GET /files/:id                                                       | Метаданные вложения                                                                                             |
| GET /files/:id/download, /thumbnail, /stream                         | Оригинал, локальная миниатюра и браузерный поток. Один байтовый Range, 206 или 416                              |
| POST /files/download-archive                                         | `{ids}`, поток ZIP вложений                                                                                     |
| POST /downloads, GET /downloads/:id                                  | Создание и использование одноразовой ссылки своей сессии. `{ids}` для вложений, `{}` для backup                 |
| GET/POST /tags, PATCH/DELETE /tags/:id                               | Имя и цвет `#RRGGBB`; при удалении удаляется связь                                                              |
| GET /devices, GET /devices/current                                   | Метаданные и presence                                                                                           |
| PATCH/DELETE /devices/:id, POST /devices/:id/revoke                  | Имя, удаление прежнего устройства и отзыв доверия                                                               |
| GET/PATCH /settings                                                  | Общие название и формат даты                                                                                    |
| GET /storage/stats, /network/info, /diagnostics                      | Хранилище, адреса, диагностика                                                                                  |
| POST /backup/export                                                  | Согласованный ZIP                                                                                               |
| POST /backup/validate                                                | multipart `archive`, проверка архива                                                                            |
| POST /backup/restore                                                 | multipart `archive`, новый `pin` и `confirm=RESTORE`                                                            |
| POST /share, POST /share/:id                                         | Приём системной multipart-навигации и одноразовое получение черновика той же сессией                            |

Ошибки содержат `error.code`, `error.message` и `error.requestId`. При конфликте 409 в `error.detail` есть актуальная запись. Основные статусы: 400 валидация, 401 сессия/PIN, 403 Origin/CSRF, 404 ресурс, 409 конфликт, 413 размер, 416 диапазон, 429 лимит, 503 обслуживание, 507 место.

Socket.IO на том же origin посылает событие `change` с `event,id,actor,type?,sender?,title?`. Значения `event`: `item:created/updated/deleted/pinned/unpinned/favorited/unfavorited`, `note:created/updated/deleted`, `tag:created/updated/deleted`, `device:connected/disconnected/updated/revoked`, `settings:updated`, `server:status`. Отзыв сессии отправляет `revoked` и закрывает соединение.
