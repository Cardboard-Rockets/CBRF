# Профиль DDL CBRF 1.0

Дата 5 декабря 2026 года. Основание — REQ-02, REQ-04, REQ-16, REQ-22, REQ-42, REQ-47, REQ-48, REQ-51 в [ТЗ](../../TZ.md). Документ детализирует проектный профиль этапа 02. Проверка реальных схем и генерация SQL выполняются последующими этапами. Синтаксис строк ENGINE, CHARACTER SET и COLLATE утверждён заказчиком 5 декабря 2026 года как уточнение REQ-48.

## Лексический слой

Каждый DDL-элемент занимает одну физическую строку после `|` в блоке `@table`. SP и HT допускаются между токенами и вокруг скобок, запятых, операторов. Ключевые слова сравниваются без учёта ASCII-регистра и экспортируются в верхнем регистре. Идентификаторы используют REQ-42, сохраняют написание и экспортируются в backticks. Зарезервированное слово в позиции имени требует backticks. Точки с запятой, SQL-комментарии, переменные, квалифицированные имена другой БД и несколько команд в строке не входят в профиль.

DDL-строка заключена в одинарные кавычки. Одинарная кавычка внутри удваивается. Обратная косая черта сохраняется как символ строки; генератор SQL кодирует значение по настройкам целевой сессии из типизированного значения. JSON-экранирование литералов записей здесь не применяется. Физические CR/LF внутри DDL-строки запрещены.

## Конечная грамматика элементов

В EBNF пробел между соседними словесными токенами обязателен. `identifier` определён основной спецификацией. `unsigned-integer` — одна или более цифр ASCII, `number` — десятичное число с необязательной дробной частью и показателем `e`/`E`; знак задаётся через `signed-number` для DEFAULT или узел unary выражения. Целые параметры валидируются отдельно от грамматики. `ddl-string` следует правилу выше.

```ebnf
unsigned-integer = digit, { digit } ;
number = ( unsigned-integer, [ ".", {digit} ]
         | ".", unsigned-integer ), [ ("e" | "E"), ["+" | "-"], unsigned-integer ] ;
digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" ;
ddl-string = "'", { "''" | ddl-character }, "'" ;
ddl-character = ? Unicode scalar value except single quote, CR and LF ? ;
ddl-element = column | primary | unique | foreign | index | check | table-option ;
column = identifier, type, { attribute } ;
type = integer-type | decimal-type | real-type | string-type | binary-type
     | temporal-type | enum-type | set-type | bit-type | "JSON" ;
integer-type = ("TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT"), ["UNSIGNED"] ;
decimal-type = ("DECIMAL" | "NUMERIC"), ["(", unsigned-integer, [",", unsigned-integer], ")"], ["UNSIGNED"] ;
real-type = "FLOAT" | ("DOUBLE", ["PRECISION"]) ;
string-type = ("CHAR", ["(", unsigned-integer, ")"] | "VARCHAR", "(", unsigned-integer, ")"
            | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT") ;
binary-type = "BINARY", ["(", unsigned-integer, ")"]
            | "VARBINARY", "(", unsigned-integer, ")"
            | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB" ;
temporal-type = "DATE" | "YEAR" | ("TIME" | "DATETIME" | "TIMESTAMP"), ["(", unsigned-integer, ")"] ;
enum-type = "ENUM", "(", ddl-string, {",", ddl-string}, ")" ;
set-type = "SET", "(", ddl-string, {",", ddl-string}, ")" ;
bit-type = "BIT", ["(", unsigned-integer, ")"] ;
attribute = "NULL" | "NOT NULL" | "AUTO_INCREMENT" | "PRIMARY KEY" | "UNIQUE", ["KEY"]
          | "DEFAULT", default-value | "COMMENT", ddl-string
          | "CHARACTER SET", identifier | "COLLATE", identifier
          | "GENERATED ALWAYS AS", "(", expression, ")", ("VIRTUAL" | "STORED")
          | "ON UPDATE", current-timestamp | check ;
signed-number = [ "+" | "-" ], number ;
default-value = "NULL" | signed-number | ddl-string | current-timestamp | "(", expression, ")" ;
current-timestamp = "CURRENT_TIMESTAMP", ["(", [unsigned-integer], ")"] ;
constraint-name = "CONSTRAINT", identifier ;
primary = [constraint-name], "PRIMARY KEY", key-columns ;
unique = [constraint-name], "UNIQUE", ["KEY" | "INDEX"], [identifier], key-columns ;
index = ("INDEX" | "KEY"), [identifier], index-columns ;
foreign = [constraint-name], "FOREIGN KEY", [identifier], key-columns,
          "REFERENCES", identifier, key-columns,
          [ delete-action, [update-action] | update-action, [delete-action] ] ;
delete-action = "ON DELETE", action ;
update-action = "ON UPDATE", action ;
action = "RESTRICT" | "CASCADE" | "SET NULL" | "NO ACTION" ;
key-columns = "(", identifier, {",", identifier}, ")" ;
index-columns = "(", index-column, {",", index-column}, ")" ;
index-column = identifier, ["(", unsigned-integer, ")"], ["ASC" | "DESC"] ;
check = [constraint-name], "CHECK", "(", expression, ")", ["ENFORCED" | "NOT ENFORCED"] ;
table-option = "ENGINE", identifier | "CHARACTER SET", identifier | "COLLATE", identifier ;
expression = logical-or ;
logical-or = logical-and, {"OR", logical-and} ;
logical-and = negation, {"AND", negation} ;
negation = {"NOT"}, comparison ;
comparison = additive, [("=" | "<>" | "!=" | "<" | "<=" | ">" | ">="), additive
           | "IS", ["NOT"], "NULL"] ;
additive = multiplicative, {("+" | "-"), multiplicative} ;
multiplicative = unary, {("*" | "/" | "%" | "DIV" | "MOD"), unary} ;
unary = {"+" | "-"}, primary-expression ;
primary-expression = number | ddl-string | "NULL" | identifier
                   | "(", expression, ")" ;
```

Это конечный базовый набор выражений. Произвольный вызов функции, подзапрос, пользовательская переменная, хранимая функция, assignment и произвольный SQL вызывают ошибку неподдерживаемой конструкции. Дополнение списка функций требует явной строки матрицы с разрешённым числом и видами аргументов и проверками обеих веток. Поддержка арифметики и сравнений обеспечивает базовые формы CHECK, generated и выражений DEFAULT. Полнота конкретных форм обязательных категорий требует сверки с конечной матрицей этапа 02. Порядок атрибутов столбца свободный, повторы одного атрибута и взаимоисключающие атрибуты вызывают ошибку. Порядок ON DELETE/ON UPDATE может быть обратным, каждая клауза встречается не более одного раза. Модель FK хранит действия отдельно от их написания.

## Матрица типов

Во всех строках предполагается наличие соответствующего типа в MySQL 8.0 и 8.4. Это документальная совместимость. Реальные тесты ограничений и round-trip выполняются этапами 05, 10 и 20.

| Группа                                            | Параметры и ограничения                                                       | Модель, экспорт и сравнение                                                    | Обязательные эталоны                                 |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------- |
| TINYINT, SMALLINT, MEDIUMINT, INT/INTEGER, BIGINT | Signed по умолчанию, UNSIGNED сохраняется                                     | INTEGER нормализуется в INT; значение хранится точно                           | Нижняя/верхняя граница, signed/unsigned, alias       |
| DECIMAL/NUMERIC                                   | M 1–65, D 0–30 и D ≤ M; без параметров DECIMAL(10,0)                          | NUMERIC → DECIMAL, точные precision/scale, значение строкой                    | M=65, D=30, ошибочные параметры, высокая точность    |
| FLOAT, DOUBLE/DOUBLE PRECISION                    | Приближённые типы, размерность из типа                                        | DOUBLE PRECISION → DOUBLE; произвольное округление запрещено                   | Граничные и соседние представимые значения           |
| CHAR, VARCHAR                                     | CHAR 0–255; VARCHAR 0–65535 с фактическим пределом строки и кодировки сервера | Длина, charset/collation сохраняются                                           | Пустое, Unicode, пробелы, предел строки              |
| TEXT-семейство                                    | Ограничения размера определяет вид и сервер                                   | Вид сохраняется; Unicode без trim и нормализации                               | Unicode, управляющие символы, большой текст          |
| BINARY, VARBINARY, BLOB-семейство                 | BINARY 0–255, VARBINARY с серверным пределом строки                           | Вид, длина и байты сохраняются, канонический Base64                            | Нулевые/завершающие байты, пустое, неверный padding  |
| DATE, YEAR                                        | Серверные диапазоны и строгая проверка                                        | Календарное значение без зависимости от ОС                                     | Границы, недопустимая дата                           |
| TIME, DATETIME, TIMESTAMP                         | FSP 0–6, по умолчанию 0                                                       | TIMESTAMP UTC; TIME как длительность; FSP сохраняется                          | Микросекунды, отрицательный TIME, >24 ч, разные зоны |
| ENUM, SET                                         | Упорядоченный список строк; SET до 64 членов                                  | Порядок и текст членов сохраняются                                             | Кавычка, запятая внутри члена, пустой член           |
| BIT                                               | M 1–64, по умолчанию 1                                                        | Ровно M символов 0/1                                                           | Ведущие нули, M=64, неверная длина                   |
| JSON                                              | Валидность значения и точность чисел                                          | Точное текстовое представление до серверной обработки, сравнение семантическое | Большие числа, вложенность, экранирование            |

Подробные числовые параметры сверены с официальной документацией [MySQL 8.4, numeric types](https://dev.mysql.com/doc/refman/8.4/en/numeric-type-syntax.html). Доступность charset/collation и ресурсные пределы проверяются на целевом сервере. Автоматическое изменение сервера и преобразование неизвестного свойства запрещены.

## Матрица структурных свойств

| Категория             | Валидация и модель                                                | Генерация/экспорт/семантическое сравнение                                                                                                                                                                                                        | Проверки                                              |
| --------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| NULL, NOT NULL        | Одно состояние nullability; PK подразумевает NOT NULL             | Сравнить эффективную nullability                                                                                                                                                                                                                 | Неявное/явное NOT NULL, конфликтующие атрибуты        |
| DEFAULT               | Исходная модель различает отсутствие, NULL, константу и выражение | Сохранять исходный вид и точное значение; сравнивать эффективную серверную семантику. Отсутствие DEFAULT и DEFAULT NULL эквивалентны только при доказанном равенстве с учётом типа, nullability и правил сервера; выражение сравнивать по дереву | Отсутствие/NULL/пустая строка, выражение              |
| AUTO_INCREMENT        | Только допустимый целочисленный столбец с требуемым индексом      | Сохранить атрибут; значение счётчика не подменяет значение строки                                                                                                                                                                                | Generated-конфликт, несколько столбцов, индекс        |
| PRIMARY/UNIQUE        | Упорядоченные столбцы, одно PK                                    | Сравнить тип, порядок, значимые имена и свойства                                                                                                                                                                                                 | Composite, перестановка, дубликат                     |
| INDEX                 | Имя, столбцы, направление, prefix                                 | Сохранять префикс и направление; KEY/INDEX — алиасы                                                                                                                                                                                              | Prefix, ASC/DESC, неизвестный столбец                 |
| FOREIGN KEY           | Имя, parent, упорядоченные пары, действия                         | Нормализовать отсутствующее действие по серверной семантике; FK не отключать                                                                                                                                                                     | Composite, SET NULL/nullability, цикл                 |
| CHECK                 | Имя, дерево выражения, enforcement                                | Сравнивать enforcement и дерево без небезопасных алгебраических упрощений                                                                                                                                                                        | Именованный, NOT ENFORCED, запрет подзапроса          |
| GENERATED             | Тип, дерево, VIRTUAL/STORED                                       | Сохранить выражение и режим, исключить из data insert                                                                                                                                                                                            | VIRTUAL/STORED различаются, ссылки столбцов           |
| COMMENT               | Строковое значение столбца                                        | Сохранить текст и кавычки при генерации                                                                                                                                                                                                          | Кавычки, backslash, Unicode                           |
| CHARACTER SET/COLLATE | Столбец или таблица; проверка согласованности и доступности       | Явно сохранить эффективное значение                                                                                                                                                                                                              | Разные collation, наследование, недоступная collation |
| ENGINE                | Одна строка таблицы; InnoDB обязателен для изменяемых таблиц      | Не подменять движок; отклонить неподходящий импорт                                                                                                                                                                                               | InnoDB, неизвестный и нетранзакционный движок         |

Пример утверждённых свойств таблицы внутри определения:

```cbrf
company_db
%CBRF 1.0
@products
|id INT NOT NULL
|price DECIMAL(10,2) NOT NULL
|quantity INT DEFAULT 0
|total DECIMAL(15,2) GENERATED ALWAYS AS (price * quantity) STORED
|PRIMARY KEY (id)
|CONSTRAINT positive_price CHECK (price >= 0)
|ENGINE InnoDB
|CHARACTER SET utf8mb4
|COLLATE utf8mb4_0900_ai_ci
---
```

Структурные формы сверены документально с [CREATE TABLE MySQL 8.0](https://dev.mysql.com/doc/refman/8.0/en/create-table.html) и [CREATE TABLE MySQL 8.4](https://dev.mysql.com/doc/refman/8.4/en/create-table.html). Полный перебор серверных параметров не выполнялся. Spatial, SRID, FULLTEXT, функциональные индексы, partitioning, table COMMENT и прочие table options отсутствуют в конечном базовом профиле этого документа. Их присутствие в исходной схеме требует явного результата неподдерживаемой конструкции, без молчаливого удаления. Дополнение профиля требует решения по конкретному синтаксису и совместимости обеих веток.

## Правила нормализации и безопасности

Порядок столбцов, ключевых частей, членов ENUM/SET и арифметических операций значим. Порядок независимых деклараций индексов нормализуется по семантической идентичности. Пробелы вне литералов и регистр ключевых слов незначимы. Имена сохраняют исходное написание, сравниваются по правилам соответствующего объекта и сервера; без серверных метаданных потенциально зависимое от регистра равенство остаётся серверной проверкой. Литералы не проходят Unicode-нормализацию.

Нормализация алиасов производится только по явно указанной строке матрицы. Выражения не сравниваются простым SQL-текстом и не упрощаются способом, меняющим NULL, collation, точность или переполнение. Свойство, отсутствующее в CBRF, не заменяется без проверки default целевого сервера. Неизвестный существенный атрибут метаданных — ошибка экспорта структуры.

Генератор SQL получает разрешённое дерево, экранирует имена отдельно, генерирует фиксированные ключевые слова и параметры. Данные записей передаются параметрами. Исходный DDL-текст не становится исполняемой командой. Критерий реализации этапов 05/08/10 — испытания всех строк матрицы на обеих ветках и отсутствие потери значимых свойств.
