# onlyoffice-workspace-fix

Восстановление работы раздела **Документы** в ONLYOFFICE Workspace после того, как Chromium
удалил поддержку XSLT (ноябрь 2026).

## Симптом

В Chrome/Edge (и любом Chromium 2026+) раздел «Документы» показывает пустые строки: иконки
файлов есть, а названий, размеров, дат и кнопок «Доступ» нет. В консоли:

```
Uncaught Can't translate xml : ReferenceError: XSLTProcessor is not defined
```

На старых браузерах (до удаления XSLT) всё работает.

## Причина

ONLYOFFICE Workspace 12.9 рендерит список файлов через XSLT **в браузере**:

1. `ASC.Files.TemplateManager` забирает шаблон у `/template.ashx?...name=collection`
   (сервер отдаёт уже собранный и локализованный XSL, ~66 КБ).
2. Получает XML с данными папки.
3. Преобразует одно в другое через `new XSLTProcessor()`.

Chromium удалил `XSLTProcessor` — шаг 3 падает, список не рисуется.

Шаблоны лежат в `/var/www/onlyoffice/WebStudio/Products/Files/Templates/` (10 файлов,
`collection.xsl` подключает остальные через `xsl:include`).

## Решение

Шим, который возвращает `XSLTProcessor` на место, а само преобразование выполняет
серверный сервис на **libxslt** — эталонной реализации XSLT.

```
браузер:  ASC.Files.TemplateManager → new XSLTProcessor()  (шим)
              │
              └─ синхронный POST /xslt-polyfill/transform (XML)
                        │
                   nginx → 127.0.0.1:5099
                        │
                   python3 + lxml (libxslt) → готовый HTML
```

Почему так, а не иначе:

- **Saxon-JS** не подошёл: браузерная сборка не публикуется в npm, а Node-версия
  (`SaxonJS2N.js`) падает в браузере на `require`.
- **Серверный XSLT «по-взрослому»** (переписать поток данных) потребовал бы правок
  и клиента, и шаблонов, и локализации — в разы больше работы при том же результате.
- **libxslt** — тот же движок, что был встроен в Chromium, поэтому вывод совпадает
  с прежним побайтово (проверено сравнением с `xsltproc`).

Дополнительно шим разворачивает самозакрывающиеся теги (`<div/>`, `<span/>`, `<resource/>`),
иначе HTML-парсер вкладывает всё содержимое строки внутрь первого такого тега и названия
файлов исчезают.

## Установка

```bash
sudo ./install.sh
```

Скрипт:

1. копирует шаблоны из установленного портала и убирает из них `<register/>`
   (директива серверной локализации, libxslt на ней падает);
2. ставит `service.py` и systemd-юнит `xslt-transform`;
3. добавляет в nginx `location /xslt-polyfill/` и вставку шима в `<head>`;
4. перезапускает nginx и сервис.

После установки **один раз** нужно забрать у портала локализованный шаблон: открыть
«Документы», `F12` → Console и выполнить

```js
(function(){
  var x = new XMLHttpRequest();
  x.open('GET', ASC.Files.Constants.URL_TEMPLATES_HANDLER, false);
  x.send();
  var y = new XMLHttpRequest();
  y.open('POST', '/xslt-polyfill/save-xsl', false);
  y.setRequestHeader('Content-Type', 'text/xml');
  y.send(x.responseText);
  console.log('save:', y.status, y.responseText);
})();
```

Ответ `ok, using /var/lib/xslt-service/localized.xsl` — шаблон принят. Без этого шага
список будет работать, но подписи («Доступ», «Документов», «вер.») останутся пустыми,
потому что локализация подставляется только серверным хендлером портала.

Затем `Ctrl+F5` в браузере.

## Проверка

В консоли должно появиться:

```
[xslt-polyfill] XSLTProcessor restored (server-side libxslt)
```

`Can't translate xml` пропадает, список файлов отображается полностью.

```bash
curl -s http://127.0.0.1:5099/health          # ok
curl -sI http://127.0.0.1/xslt-polyfill/xslt-shim.js   # 200
```

## Удаление

```bash
sudo ./uninstall.sh
```

Портал возвращается к прежнему состоянию: удаляется `location` из nginx, останавливается
и отключается сервис, стираются файлы из `/opt/xslt-service` и `/var/www/onlyoffice/xslt-polyfill`.

## Ограничения

- Преобразование идёт синхронным XHR. На локальном сервисе это единицы миллисекунд
  (замер: ~5 мс), но при очень больших папках задержка растёт вместе с размером XML.
- Локализованный шаблон кешируется. После смены языка портала или обновления
  ONLYOFFICE его нужно забрать заново (тот же сниппет).
- Если `XSLTProcessor` вернут в браузеры, шим сам отключится: он ставится только
  при отсутствии нативного объекта.

## Проверено на

| Компонент | Версия |
|---|---|
| ONLYOFFICE Community Server | 12.9.0.1980 |
| ONLYOFFICE Document Server | 10.0.0-169 |
| ОС | Ubuntu 24.04 |
| Браузер | Edge / Chromium 2026 без XSLT |
