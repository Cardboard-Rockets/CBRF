# Диагностики грамматики CBRF 1.0

Контракт этапа 02 детализирует REQ-25, REQ-39, REQ-45, REQ-49 и REQ-50. Реализация диагностики в Core относится к этапам 03–04. Коды стабильны и не переводятся. Все перечисленные отказы имеют severity `error`. Категории `encoding`, `syntax`, `semantic` обозначают уровень проверки. Сообщения не содержат значения записей, исходную строку, пароли или ключи.

## Координаты

`line` и `column` начинаются с 1 и считают физические строки и кодовые точки исходного текста. Табуляция занимает одну позицию. BOM в начале исключается из столбцов, но включается в абсолютный байтовый offset при его наличии. CRLF считается одним окончанием строки. Диапазон `start` включён, `end` исключён. Related positions указывают первоначальное объявление при повторе. Адаптер VS Code переводит координаты в UTF-16 с отсчётом от нуля.

При повреждённом UTF-8 позиция указывает начало некорректной последовательности после последнего корректно декодированного префикса, байтовое смещение указывает её первый байт. При EOF позиция следует за последней кодовой точкой, после LF это следующая строка, столбец 1. Текст сообщения не служит идентификатором ошибки.

## Каталог

| Код                                  | Категория           | RU                                                               | EN                                                                |
| ------------------------------------ | ------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------- |
| INVALID_ENCODING                     | encoding            | Некорректная кодировка или окончание строки.                     | Invalid encoding or line ending.                                  |
| SYNTAX_ERROR                         | syntax              | Недопустимая конструкция CBRF.                                   | Invalid CBRF construct.                                           |
| INVALID_WHITESPACE                   | syntax              | Недопустимый пробельный символ.                                  | Invalid whitespace character.                                     |
| INVALID_IDENTIFIER                   | syntax              | Некорректный идентификатор.                                      | Invalid identifier.                                               |
| INVALID_ESCAPE                       | syntax              | Некорректная escape-последовательность.                          | Invalid escape sequence.                                          |
| UNTERMINATED_STRING                  | syntax              | Строковый литерал не закрыт.                                     | Unterminated string literal.                                      |
| UNTERMINATED_BLOCK                   | syntax              | Блок не завершён разделителем.                                   | Block terminator is missing.                                      |
| UNSUPPORTED_CBRF_VERSION             | syntax              | Версия формата не поддерживается.                                | Unsupported format version.                                       |
| MYSQL_OBJECT_DEFINITION_UNAVAILABLE  | semantic            | Определение объекта MySQL недоступно для чтения.                 | The MySQL object definition is not available for reading.         |
| EXPORT_OBJECTS_REQUIRE_V2_STRUCTURE  | semantic            | Для SQL-объектов нужен экспорт структуры CBRF 2.0.               | SQL objects require CBRF 2.0 structure export.                    |
| EXPORT_UNRESOLVED_OBJECT_DEPENDENCY  | semantic            | Не удалось включить непроверенную зависимость SQL-объекта.       | An unresolved SQL object dependency could not be included.        |
| EXPORT_OBJECTS_CHANGED               | semantic            | Набор SQL-объектов или их определения изменились при экспорте.   | SQL objects or their definitions changed during export.           |
| EXPORT_VISIBLE_OBJECTS_ONLY          | semantic            | Экспортированы только объекты, видимые выбранному аккаунту.      | Only objects visible to the selected account were exported.       |
| CBRF_V2_TARGET_MISMATCH              | semantic            | База из файла CBRF 2.0 не совпадает с целевой.                   | The CBRF 2.0 file does not name the target database.              |
| CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE   | semantic            | Контекст, права или эквивалентность объекта не подтверждены.     | Object context, privileges or equivalence could not be verified.  |
| CBRF_V2_EXISTING_TRIGGERS            | semantic            | В целевой таблице есть активные триггеры вставки или обновления. | The target table has active insert or update triggers.            |
| CBRF_V2_OBJECT_INCOMPATIBLE          | semantic            | Существующий SQL-объект или контекст несовместим с файлом.       | The existing SQL object or context is incompatible with the file. |
| CBRF_V2_DEFINER_CHANGED              | semantic            | Выбрана замена владельца объекта текущим аккаунтом.              | The object's definer is set to the current account by policy.     |
| CBRF_V2_DEFINER_UNCONFIRMED          | semantic            | Чужой DEFINER требует подтверждения и проверенных полномочий.    | A foreign definer requires approval and verified privileges.      |
| CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED | semantic            | Зависимость SQL-объекта не подтверждена.                         | A SQL object dependency could not be verified.                    |
| CBRF_V2_OBJECT_DEPENDENCY_CYCLE      | semantic            | Зависимости SQL-объектов не допускают безопасного порядка.       | SQL object dependencies do not allow a safe order.                |
| CBRF_V2_DEFERRED_ROUTINE_ORDER       | semantic            | Порядок цикла процедур или функций отложен до проверки сервером. | Routine cycle order is deferred to MySQL verification.            |
| INVALID_SQL_OBJECT                   | syntax              | Недопустимый SQL в определении объекта CBRF 2.0.                 | Invalid SQL in a CBRF 2.0 object definition.                      |
| SQL_OBJECT_EXTRA_STATEMENT           | syntax              | Блок должен содержать ровно одно определение CREATE.             | The object block must contain exactly one CREATE definition.      |
| SQL_OBJECT_COMPLEXITY_LIMIT          | syntax              | Превышено ограничение сложности SQL-блока.                       | SQL object complexity limit exceeded.                             |
| INVALID_OBJECT_METADATA              | syntax              | Недопустимые метаданные объекта CBRF 2.0.                        | Invalid CBRF 2.0 object metadata.                                 |
| INVALID_OBJECT_BODY                  | syntax              | Строка SQL должна начинаться с маркера объекта.                  | SQL row must start with the object row marker.                    |
| EMPTY_OBJECT_BODY                    | syntax              | У объекта нет SQL-тела.                                          | Object has no SQL body.                                           |
| OBJECT_BODY_LIMIT                    | syntax              | Превышено ограничение размера SQL-блоков.                        | SQL object size limit exceeded.                                   |
| DUPLICATE_OBJECT_DEFINITION          | semantic            | Определение объекта с таким именем уже есть.                     | An object with this name is already defined.                      |
| VIEW_SELECTED_FOR_DATA               | semantic            | Записи нельзя импортировать в представление.                     | A view cannot be selected for data import.                        |
| CBRF_V2_CREATE_UNSUPPORTED           | semantic            | Невозможно безопасно сгенерировать CREATE объекта CBRF 2.0.      | The CBRF 2.0 object cannot be safely compiled to CREATE.          |
| CBRF_V2_CREATE_UNCERTAIN             | semantic            | Создание SQL-объекта не подтверждено.                            | The SQL object creation could not be confirmed.                   |
| CBRF_V2_DATA_EXECUTOR_NOT_AVAILABLE  | semantic            | Импорт строк CBRF 2.0 пока недоступен.                           | CBRF 2.0 data import is not available yet.                        |
| CBRF_V2_EXECUTOR_NOT_AVAILABLE       | semantic            | Исполнение импорта CBRF 2.0 пока недоступно.                     | CBRF 2.0 import execution is not available yet.                   |
| LATE_VERSION_DECLARATION             | syntax              | Версия объявлена после второй строки.                            | Version declared after the second line.                           |
| DUPLICATE_VERSION_DECLARATION        | syntax              | Версия объявлена повторно.                                       | Duplicate version declaration.                                    |
| MISSING_SELECTION                    | semantic            | Перед записью требуется выбор таблицы.                           | A table selection is required before a record.                    |
| INVALID_COLUMN_SELECTION             | syntax или semantic | Некорректный список столбцов.                                    | Invalid column selection.                                         |
| DUPLICATE_COLUMN_SELECTION           | semantic            | Столбец выбран повторно.                                         | Column selected more than once.                                   |
| DUPLICATE_TABLE_DEFINITION           | semantic            | Структура таблицы определена повторно.                           | Table structure defined more than once.                           |
| VALUE_COUNT_MISMATCH                 | semantic            | Число значений не соответствует числу столбцов.                  | Value count does not match column count.                          |
| INVALID_BASE64                       | semantic            | Некорректное каноническое значение Base64.                       | Invalid canonical Base64 value.                                   |
| UNSUPPORTED_STRUCTURE_ELEMENT        | semantic            | Элемент структуры не входит в профиль.                           | Structure element is outside the profile.                         |

| COLUMN_NOT_FOUND | semantic | Столбец отсутствует в определении таблицы. | Column is absent from the table definition. |
| DUPLICATE_COLUMN_DEFINITION | semantic | Столбец определён повторно. | Column defined more than once. |
| INVALID_STRUCTURE | semantic | Некорректная структура таблицы. | Invalid table structure. |
| GENERATED_COLUMN_SELECTED | semantic | Вычисляемый столбец недоступен для вставки. | Generated column is not writable. |
| VALUE_CONVERSION_ERROR | semantic | Значение не соответствует определению столбца. | Value does not match the column definition. |

| DATABASE_NOT_FOUND | semantic | Целевая база данных отсутствует. | Target database does not exist. |
| UNSUPPORTED_MYSQL_VERSION | semantic | Версия сервера MySQL не поддерживается. | Unsupported MySQL server version. |
| TABLE_STRUCTURE_MISMATCH | semantic | Структуры таблиц различаются. | Table structures differ. |
| TLS_ERROR | semantic | Защищённое подключение не установлено. | Secure connection could not be established. |
| MYSQL_CONNECTION_ERROR | semantic | Подключение к MySQL не установлено. | MySQL connection could not be established. |
| MYSQL_METADATA_ERROR | semantic | Не удалось получить метаданные MySQL. | Could not read MySQL metadata. |

`INVALID_COLUMN_SELECTION` имеет категорию `syntax` при пустом списке и `semantic` при смешении wildcard с явными столбцами. Одиночный CR получает `INVALID_ENCODING`. `SYNTAX_ERROR` охватывает неизвестный маркер, inline-комментарий, ошибочное специальное значение ; новый блок до обязательного разделителя получает UNTERMINATED_BLOCK на новом маркере. Неподдерживаемая DDL-конструкция отличается от повреждённой грамматики DDL, для которой используется `SYNTAX_ERROR`.

## Приоритет и место ошибки

Проверки выполняются по уровням. Декодирование выполняется по мере потребления входа, затем проверяется заголовок, директива второй строки, синтаксис и доступная автономная семантика тела. Ошибка кодировки приоритетна в текущем потребляемом участке. Ранний отказ не требует чтения хвоста файла и не заменяется ошибкой из ещё не потреблённого хвоста. Неподдерживаемая версия второй строки останавливает обработку до тела. Вторая встреченная директива получает `DUPLICATE_VERSION_DECLARATION`; первая директива после второй физической строки получает `LATE_VERSION_DECLARATION`.

В одном проходе первичной является первая обнаруженная ошибка в порядке потребления исходного текста. Ошибки, требующие закрытия блока, обнаруживаются при закрытии. Этот порядок позволяет потоковому Core возвращать первый отказ без чтения остального файла. Ошибки после повреждённой кодировки или нераспознанного блока не порождаются на основе выдуманной модели. Сбор дополнительных независимых диагностик допустим только после подтверждённой границы восстановления, в исходном порядке. Импорт при наличии любой ошибки запрещён.

| Условие                                        | Основная позиция                                      |
| ---------------------------------------------- | ----------------------------------------------------- |
| Неподдерживаемая версия                        | Первая цифра номера версии                            |
| Поздняя или повторная версия                   | `%` соответствующей директивы                         |
| Невалидный escape, включая одиночный surrogate | Начальный backslash                                   |
| Незакрытый строковый литерал                   | EOL или EOF, на котором ожидалась закрывающая кавычка |
| Управляющий символ без экранирования           | Сам символ                                            |
| Незакрытый блок на EOF                         | EOF                                                   |
| Пустой selection                               | Начало строки его разделителя                         |
| Смешанный wildcard                             | Начало строки первого несовместимого column-choice    |
| Повторный столбец или definition               | Первый символ повторного имени, related — первое имя  |
| VALUE_COUNT_MISMATCH                           | Начало строки разделителя записи                      |
| INVALID_BASE64                                 | Начало содержимого строкового литерала                |
| MISSING_SELECTION                              | Маркер `!` первой записи без активного выбора         |
| Неподдерживаемый элемент DDL                   | Первый токен элемента за пределами профиля            |

Проверка размерности выполняется при закрытии записи. Такой порядок сохраняет однозначный ожидаемый исход и при лишнем значении до разделителя. Для неизвестных типов Base64 не проверяется. Недостаточные сведения о wildcard, регистре или collation обозначаются как отложенная серверная проверка в модели результата. Это ограничение автономной проверки, а не утверждение успешности серверной семантики.

## Эталонный corpus и границы

Точные байты и ожидаемые позиции представлены в `tests/fixtures/grammar/manifest.json`. Ожидаемые модели являются проекциями существенных полей. Код и позиция сохраняют одинаковый смысл для CLI, Desktop и VS Code. Системная локаль влияет только на текст RU/EN.

Согласованные серверные коды `DATABASE_NOT_FOUND`, `TABLE_STRUCTURE_MISMATCH`, `CIRCULAR_DEPENDENCY`, `UNSUPPORTED_MYSQL_VERSION` и статус `CANCELLED` сохраняются. Серверные ошибки, неизвестный исход COMMIT, публичные exit codes CLI и транспортные DTO детализируются в соответствующих последующих этапах. Отчёт UTF-8 `.log` регулируется REQ-25.

Диагностики этапа 06: `CIRCULAR_DEPENDENCY` — доказанный неразрешимый цикл; `DEPENDENCY_VALUE_UNKNOWN` — зависимость невозможно разрешить до записи; `MISSING_PARENT_RECORD` — родитель отсутствует; `TABLE_NOT_FOUND` — таблица отсутствует и не определена в документе. Сообщения RU/EN в общем каталоге; значения записей не включаются.

Диагностики этапа 07: INPUT_CHANGED — вход изменился при подготовке; PLAN_RESOURCE_UNAVAILABLE — необходимый ресурс плана недоступен. Сообщения RU/EN безопасны и не содержат записей или локальных путей.

Этап 08 добавляет INVALID_IMPORT_PLAN, UNSUPPORTED_IMPORT_MODE, PLAN_STALE, IMPORT_FAILED, IMPORT_QUERY_FAILED, IMPORT_SAFETY_UNCONFIRMED, IMPORT_SESSION_BUSY, IMPORT_DDL_IN_TRANSACTION, IMPORT_MODE_UNSUPPORTED. Каталог RU/EN не содержит SQL, паролей и значений записей. OUTCOME_UNKNOWN — отдельный исход, не подтверждение отката.
