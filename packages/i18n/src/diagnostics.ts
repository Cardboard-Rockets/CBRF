/** Shared safe diagnostic text, mirrored from the normative RU/EN catalogue. */
const diagnosticMessages: Readonly<
  Record<string, Readonly<{ ru: string; en: string }>>
> = Object.freeze({
  INVALID_ENCODING: {
    ru: "Некорректная кодировка или окончание строки.",
    en: "Invalid encoding or line ending.",
  },
  SYNTAX_ERROR: {
    ru: "Недопустимая конструкция CBRF.",
    en: "Invalid CBRF construct.",
  },
  INVALID_WHITESPACE: {
    ru: "Недопустимый пробельный символ.",
    en: "Invalid whitespace character.",
  },
  INVALID_IDENTIFIER: {
    ru: "Некорректный идентификатор.",
    en: "Invalid identifier.",
  },
  INVALID_ESCAPE: {
    ru: "Некорректная escape-последовательность.",
    en: "Invalid escape sequence.",
  },
  UNTERMINATED_STRING: {
    ru: "Строковый литерал не закрыт.",
    en: "Unterminated string literal.",
  },
  UNTERMINATED_BLOCK: {
    ru: "Блок не завершён разделителем.",
    en: "Block terminator is missing.",
  },
  UNSUPPORTED_CBRF_VERSION: {
    ru: "Версия формата не поддерживается.",
    en: "Unsupported format version.",
  },
  MYSQL_OBJECT_DEFINITION_UNAVAILABLE: {
    ru: "Определение объекта MySQL недоступно для чтения.",
    en: "The MySQL object definition is not available for reading.",
  },
  EXPORT_OBJECTS_REQUIRE_V2_STRUCTURE: {
    ru: "Для SQL-объектов нужен экспорт структуры CBRF 2.0.",
    en: "SQL objects require CBRF 2.0 structure export.",
  },
  EXPORT_UNRESOLVED_OBJECT_DEPENDENCY: {
    ru: "Не удалось включить непроверенную зависимость SQL-объекта.",
    en: "An unresolved SQL object dependency could not be included.",
  },
  EXPORT_OBJECTS_CHANGED: {
    ru: "Набор SQL-объектов или их определения изменились при экспорте.",
    en: "SQL objects or their definitions changed during export.",
  },
  EXPORT_VISIBLE_OBJECTS_ONLY: {
    ru: "Экспортированы только объекты, видимые выбранному аккаунту.",
    en: "Only objects visible to the selected account were exported.",
  },
  CBRF_V2_POLICY_INVALID: {
    ru: "Недопустимые настройки импорта SQL-объектов.",
    en: "Invalid SQL object import settings.",
  },
  CBRF_V2_ROWS_COMMITTED_TRIGGERS_INCOMPLETE: {
    ru: "Строки сохранены, но не все триггеры установлены. Проверьте базу перед повтором.",
    en: "Rows were committed, but not all triggers were installed. Check the target before retrying.",
  },
  CBRF_V2_TARGET_MISMATCH: {
    ru: "База из файла CBRF 2.0 не совпадает с целевой.",
    en: "The CBRF 2.0 file does not name the target database.",
  },
  CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE: {
    ru: "Контекст, права или эквивалентность объекта не подтверждены.",
    en: "Object context, privileges or equivalence could not be verified.",
  },
  CBRF_V2_EXISTING_TRIGGERS: {
    ru: "В целевой таблице есть активные триггеры вставки или обновления.",
    en: "The target table has active insert or update triggers.",
  },
  CBRF_V2_OBJECT_INCOMPATIBLE: {
    ru: "Существующий SQL-объект или контекст несовместим с файлом.",
    en: "The existing SQL object or context is incompatible with the file.",
  },
  CBRF_V2_DEFINER_CHANGED: {
    ru: "Выбрана замена владельца объекта текущим аккаунтом.",
    en: "The object's definer is set to the current account by policy.",
  },
  CBRF_V2_DEFINER_UNCONFIRMED: {
    ru: "Чужой DEFINER требует подтверждения и проверенных полномочий.",
    en: "A foreign definer requires approval and verified privileges.",
  },
  CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED: {
    ru: "Зависимость SQL-объекта не подтверждена.",
    en: "A SQL object dependency could not be verified.",
  },
  CBRF_V2_OBJECT_DEPENDENCY_CYCLE: {
    ru: "Зависимости SQL-объектов не допускают безопасного порядка.",
    en: "SQL object dependencies do not allow a safe order.",
  },
  CBRF_V2_DEFERRED_ROUTINE_ORDER: {
    ru: "Порядок цикла процедур или функций отложен до проверки сервером.",
    en: "Routine cycle order is deferred to MySQL verification.",
  },
  INVALID_SQL_OBJECT: {
    ru: "Недопустимый SQL в определении объекта CBRF 2.0.",
    en: "Invalid SQL in a CBRF 2.0 object definition.",
  },
  SQL_OBJECT_EXTRA_STATEMENT: {
    ru: "Блок должен содержать ровно одно определение CREATE.",
    en: "The object block must contain exactly one CREATE definition.",
  },
  SQL_OBJECT_COMPLEXITY_LIMIT: {
    ru: "Превышено ограничение сложности SQL-блока.",
    en: "SQL object complexity limit exceeded.",
  },
  INVALID_OBJECT_METADATA: {
    ru: "Недопустимые метаданные объекта CBRF 2.0.",
    en: "Invalid CBRF 2.0 object metadata.",
  },
  INVALID_OBJECT_BODY: {
    ru: "Строка SQL должна начинаться с маркера объекта.",
    en: "SQL row must start with the object row marker.",
  },
  EMPTY_OBJECT_BODY: {
    ru: "У объекта нет SQL-тела.",
    en: "Object has no SQL body.",
  },
  OBJECT_BODY_LIMIT: {
    ru: "Превышено ограничение размера SQL-блоков.",
    en: "SQL object size limit exceeded.",
  },
  DUPLICATE_OBJECT_DEFINITION: {
    ru: "Определение объекта с таким именем уже есть.",
    en: "An object with this name is already defined.",
  },
  VIEW_SELECTED_FOR_DATA: {
    ru: "Записи нельзя импортировать в представление.",
    en: "A view cannot be selected for data import.",
  },
  CBRF_V2_CREATE_UNSUPPORTED: {
    ru: "Невозможно безопасно сгенерировать CREATE объекта CBRF 2.0.",
    en: "The CBRF 2.0 object cannot be safely compiled to CREATE.",
  },
  CBRF_V2_OBJECTS_REMAIN_AFTER_FAILURE: {
    ru: "Созданные SQL-объекты могут остаться после сбоя.",
    en: "Created SQL objects can remain after a failure.",
  },
  CBRF_V2_CREATE_UNCERTAIN: {
    ru: "Создание SQL-объекта не подтверждено.",
    en: "The SQL object creation could not be confirmed.",
  },
  CBRF_V2_DATA_EXECUTOR_NOT_AVAILABLE: {
    ru: "Импорт строк CBRF 2.0 пока недоступен.",
    en: "CBRF 2.0 data import is not available yet.",
  },
  CBRF_V2_EXECUTOR_NOT_AVAILABLE: {
    ru: "Исполнение импорта CBRF 2.0 пока недоступно.",
    en: "CBRF 2.0 import execution is not available yet.",
  },
  LATE_VERSION_DECLARATION: {
    ru: "Версия объявлена после второй строки.",
    en: "Version declared after the second line.",
  },
  DUPLICATE_VERSION_DECLARATION: {
    ru: "Версия объявлена повторно.",
    en: "Duplicate version declaration.",
  },
  MISSING_SELECTION: {
    ru: "Перед записью требуется выбор таблицы.",
    en: "A table selection is required before a record.",
  },
  INVALID_COLUMN_SELECTION: {
    ru: "Некорректный список столбцов.",
    en: "Invalid column selection.",
  },
  DUPLICATE_COLUMN_SELECTION: {
    ru: "Столбец выбран повторно.",
    en: "Column selected more than once.",
  },
  DUPLICATE_TABLE_DEFINITION: {
    ru: "Структура таблицы определена повторно.",
    en: "Table structure defined more than once.",
  },
  VALUE_COUNT_MISMATCH: {
    ru: "Число значений не соответствует числу столбцов.",
    en: "Value count does not match column count.",
  },
  INVALID_BASE64: {
    ru: "Некорректное каноническое значение Base64.",
    en: "Invalid canonical Base64 value.",
  },
  UNSUPPORTED_STRUCTURE_ELEMENT: {
    ru: "Элемент структуры не входит в профиль.",
    en: "Structure element is outside the profile.",
  },
  COLUMN_NOT_FOUND: {
    ru: "Столбец отсутствует в определении таблицы.",
    en: "Column is absent from the table definition.",
  },
  DUPLICATE_COLUMN_DEFINITION: {
    ru: "Столбец определён повторно.",
    en: "Column defined more than once.",
  },
  INVALID_STRUCTURE: {
    ru: "Некорректная структура таблицы.",
    en: "Invalid table structure.",
  },
  GENERATED_COLUMN_SELECTED: {
    ru: "Вычисляемый столбец недоступен для вставки.",
    en: "Generated column is not writable.",
  },
  VALUE_CONVERSION_ERROR: {
    ru: "Значение не соответствует определению столбца.",
    en: "Value does not match the column definition.",
  },
  DATABASE_NOT_FOUND: {
    ru: "Целевая база данных отсутствует.",
    en: "Target database does not exist.",
  },
  UNSUPPORTED_MYSQL_VERSION: {
    ru: "Версия сервера MySQL не поддерживается.",
    en: "Unsupported MySQL server version.",
  },
  TABLE_STRUCTURE_MISMATCH: {
    ru: "Структуры таблиц различаются.",
    en: "Table structures differ.",
  },
  TLS_ERROR: {
    ru: "Защищённое подключение не установлено.",
    en: "Secure connection could not be established.",
  },
  MYSQL_CONNECTION_ERROR: {
    ru: "Подключение к MySQL не установлено.",
    en: "MySQL connection could not be established.",
  },
  MYSQL_METADATA_ERROR: {
    ru: "Не удалось получить метаданные MySQL.",
    en: "Could not read MySQL metadata.",
  },
  CIRCULAR_DEPENDENCY: {
    ru: "Неразрешимый цикл зависимостей.",
    en: "Unresolvable dependency cycle.",
  },
  DEPENDENCY_VALUE_UNKNOWN: {
    ru: "Зависимость нельзя определить до записи.",
    en: "Dependency cannot be resolved before writing.",
  },
  MISSING_PARENT_RECORD: {
    ru: "Родительская запись отсутствует.",
    en: "Parent record is missing.",
  },
  TABLE_NOT_FOUND: { ru: "Таблица не найдена.", en: "Table was not found." },
  INPUT_CHANGED: {
    ru: "Входные данные изменились.",
    en: "Input data changed.",
  },
  PLAN_RESOURCE_UNAVAILABLE: {
    ru: "Ресурс плана недоступен.",
    en: "Plan resource is unavailable.",
  },
  INVALID_IMPORT_PLAN: {
    ru: "Недействительный план импорта.",
    en: "Invalid import plan.",
  },
  UNSUPPORTED_IMPORT_MODE: {
    ru: "Режим импорта пока не поддерживается.",
    en: "Import mode is not supported at this stage.",
  },
  PLAN_STALE: {
    ru: "План устарел; требуется повторное планирование.",
    en: "Plan is stale; replan before importing.",
  },
  IMPORT_FAILED: { ru: "Импорт не выполнен.", en: "Import failed." },
  IMPORT_QUERY_FAILED: {
    ru: "Запрос импорта не выполнен.",
    en: "Import query failed.",
  },
  IMPORT_SAFETY_UNCONFIRMED: {
    ru: "Безопасность изменений не подтверждена.",
    en: "Safety of changes could not be confirmed.",
  },
  IMPORT_SESSION_BUSY: {
    ru: "Сессия импорта занята.",
    en: "Import session is busy.",
  },
  IMPORT_DDL_IN_TRANSACTION: {
    ru: "DDL недопустим внутри транзакции данных.",
    en: "DDL is not allowed in the data transaction.",
  },
  PROFILE_INVALID: {
    ru: "Некорректные поля профиля.",
    en: "Invalid profile fields.",
  },
  PROFILE_TLS_REQUIRED: {
    ru: "Без TLS можно подключаться только к локальному MySQL.",
    en: "Only local MySQL can use plaintext.",
  },
  PROFILE_TLS_PAIR_REQUIRED: {
    ru: "Для mTLS нужны сертификат и приватный ключ.",
    en: "mTLS requires both a client certificate and its private key.",
  },
  PROFILE_TLS_PAIR_MISMATCH: {
    ru: "Приватный ключ не соответствует сертификату.",
    en: "The private key does not match the client certificate.",
  },
  PROFILE_TLS_MATERIAL_INVALID: {
    ru: "Не удалось безопасно прочитать сертификат или ключ TLS.",
    en: "The TLS certificate or key could not be read safely.",
  },
  PROFILE_TLS_CERTIFICATE_EXPIRED: {
    ru: "Сертификат TLS просрочен или ещё не действителен.",
    en: "A TLS certificate is expired or not yet valid.",
  },
  PROFILE_STORE_READ_FAILED: {
    ru: "Не удалось прочитать профили подключений.",
    en: "Connection profiles could not be read.",
  },
  PROFILE_STORE_WRITE_FAILED: {
    ru: "Не удалось сохранить профили подключений.",
    en: "Connection profiles could not be saved.",
  },
  PROFILE_NOT_FOUND: {
    ru: "Профиль подключения не найден.",
    en: "The connection profile was not found.",
  },
  OPERATION_FAILED: {
    ru: "Операцию не удалось завершить.",
    en: "The operation could not be completed.",
  },
  OPERATION_LOG_WRITE_FAILED: {
    ru: "Не удалось сохранить отчёт операции.",
    en: "The operation report could not be saved.",
  },
  OPERATION_JOURNAL_ERROR: {
    ru: "Не удалось сохранить состояние операции для восстановления.",
    en: "Operation state could not be saved for recovery.",
  },
  VALIDATE_FILE_READ_FAILED: {
    ru: "Не удалось прочитать файл для автономной проверки.",
    en: "The file could not be read for offline validation.",
  },
  DRY_RUN_FAILED: {
    ru: "Не удалось построить предварительный план импорта.",
    en: "The import preview could not be prepared.",
  },
  EXPORT_OPTIONS_INVALID: {
    ru: "Некорректно указаны параметры экспорта.",
    en: "The export options are invalid.",
  },
  EXPORT_TABLES_REQUIRED: {
    ru: "Нет таблиц для экспорта.",
    en: "No tables are available for export.",
  },
  EXPORT_SCHEMA_CHANGED: {
    ru: "Структура исходной базы изменилась во время подготовки экспорта.",
    en: "The source database schema changed while preparing export.",
  },
  EXPORT_MYSQL_READ_FAILED: {
    ru: "Не удалось безопасно прочитать снимок MySQL.",
    en: "The MySQL snapshot could not be read safely.",
  },
  EXPORT_DESTINATION_EXISTS: {
    ru: "Файл назначения уже существует. Выбери другое имя или подтверди замену.",
    en: "The destination already exists. Choose another name or confirm replacement.",
  },
  EXPORT_FAILED: {
    ru: "Не удалось сохранить экспорт.",
    en: "The export could not be saved.",
  },
  IMPORT_DUPLICATE_UNCONFIRMED: {
    ru: "Дубликат или безопасность его обработки нельзя подтвердить.",
    en: "The duplicate or the safety of handling it could not be verified.",
  },
  IMPORT_DUPLICATE_TEMP_REQUIRED: {
    ru: "Для проверки дубликата нужно право CREATE TEMPORARY TABLES.",
    en: "Checking the duplicate requires the CREATE TEMPORARY TABLES privilege.",
  },
  IMPORT_DUPLICATE_AMBIGUOUS: {
    ru: "Уникальные ключи указывают на разные существующие записи.",
    en: "Unique keys point to different existing rows.",
  },
  IMPORT_DUPLICATE_FOREIGN_KEY: {
    ru: "Дубликат также нарушает ограничение внешнего ключа.",
    en: "The duplicate also violates a foreign key constraint.",
  },
  IMPORT_MODE_UNSUPPORTED: {
    ru: "Режим импорта не поддерживается.",
    en: "Import mode is unsupported.",
  },
  CANCELLED: { ru: "Операция отменена.", en: "Operation cancelled." },
});

/** Unknown locale falls back to English; unknown codes never echo untrusted input. */
export function formatDiagnostic(code: string, locale: string = "en"): string {
  const language = locale === "ru" ? "ru" : "en";
  const message = Object.hasOwn(diagnosticMessages, code)
    ? diagnosticMessages[code]
    : undefined;
  return (
    message?.[language] ??
    (language === "ru" ? "Ошибка операции CBRF." : "CBRF operation failed.")
  );
}
