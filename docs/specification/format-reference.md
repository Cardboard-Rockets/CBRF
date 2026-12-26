# CBRF format reference / Справочник синтаксиса

This reference summarizes the released syntax. / Справочник описывает синтаксис опубликованных форматов.

## Document and values / Документ и значения

| Syntax / Синтаксис         | English                                                               | Русский                                                                  |
| -------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| First line / первая строка | Existing target schema name                                           | Имя существующей целевой схемы                                           |
| `%CBRF 1.0` / `%CBRF 2.0`  | Optional version on physical line 2; 2.0 objects require explicit 2.0 | Версия на второй физической строке; SQL-объекты требуют явной версии 2.0 |
| `#`                        | Comment line outside SQL body                                         | Строка комментария вне SQL-тела                                          |
| `@table`                   | Table definition                                                      | Определение таблицы                                                      |
| `\|table\|`                | Strict duplicate-key mode                                             | Строгий режим конфликта ключей                                           |
| `\|table\|?`               | Skip duplicate rows                                                   | Пропуск конфликтующих строк                                              |
| `\|table\|+`               | Update duplicate rows                                                 | Обновление конфликтующих строк                                           |
| `\|column`                 | Column selection; `\|*` for sole wildcard                             | Выбор столбца; `\|*` — единственная маска                                |
| `!"text"`                  | Value with JSON string escaping                                       | Значение с JSON-экранированием                                           |
| `!NULL`                    | SQL NULL (not the text `"NULL"`)                                      | SQL NULL, не строка `"NULL"`                                             |
| `!DEFAULT`                 | Column default (when allowed)                                         | Значение по умолчанию, если допустимо                                    |
| `---`                      | End of definition, selection, record or SQL object                    | Конец определения, выбора, записи или SQL-объекта                        |

- UTF-8 only; BOM is allowed at the start; LF or CRLF. Export writes UTF-8 without BOM and LF. / Только UTF-8; BOM допустим в начале, окончания строк LF или CRLF. Экспорт — UTF-8 без BOM, LF.
- Bare identifiers start with ASCII letter or underscore; other supported names use backticks. A literal backtick in a name is doubled. / Простые идентификаторы начинаются с латинской буквы или `_`; остальные допустимые имена заключаются в обратные кавычки, сама обратная кавычка удваивается.
- Each selected column consumes one value in order, even NULL and DEFAULT. Repeated records reuse the selection. / Каждому выбранному столбцу соответствует одно значение в заданном порядке; выбор действует для последующих записей.
- Quotes, backslashes, newlines and tabs in values use JSON escapes (`\"`, `\\`, `\n`, `\t`); Unicode escapes must represent valid scalar values, including surrogate pairs where needed. / Кавычки, обратные слеши, переводы строк и табуляция экранируются по JSON; Unicode-последовательности должны быть корректными.
- Binary columns use canonical standard padded Base64 (empty string is empty binary data); the column type determines interpretation. / Для двоичных столбцов применяется канонический стандартный Base64 с заполнением; пустая строка означает пустые двоичные данные.
- In 2.0 only bare `*` is the wildcard; the legacy 1.0 single quoted wildcard behavior is preserved. / В 2.0 только `*` без кавычек означает маску; старое поведение 1.0 сохранено.
- The export lists writable columns explicitly and does not export generated-column values. / Экспорт явно перечисляет записываемые столбцы и исключает значения вычисляемых столбцов.

## SQL object blocks / SQL-объекты (2.0)

| Header / Заголовок | Object / Объект              |
| ------------------ | ---------------------------- |
| `view@name`        | View / представление         |
| `trigger@name`     | Trigger / триггер            |
| `procedure@name`   | Stored procedure / процедура |
| `function@name`    | Stored function / функция    |

Use applicable `\|%KEY value` metadata before SQL rows. Prefix every SQL line with `\|` and write the tail of one CREATE statement, not an additional CREATE or a client-side DELIMITER command. / Метаданные `\|%KEY value` должны предшествовать строкам SQL. Каждая строка SQL начинается с `\|`; указывается продолжение одной команды CREATE без повторного CREATE или клиентского DELIMITER.

See the exact [1.0 grammar](document-grammar.ebnf), [2.0 grammar](document-grammar-v2.ebnf), [table DDL profile](ddl-profile.md), [SQL object profile](object-profile-v2.md) and [full 2.0 example](../../examples/tasks-v2.cbrf). / Точная грамматика и профили приведены по ссылкам выше.
