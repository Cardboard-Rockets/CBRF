/** Keep raw SQL object identifiers inside the host; UIs choose by position. */
export async function exportScope({
  version,
  mode,
  choose,
  pickMany,
  inventory,
  tr,
}) {
  const withObjects = version === "2.0" && mode !== "data";
  const scope = await choose(tr("Export scope", "Область экспорта"), [
    {
      label: withObjects
        ? tr(
            "All visible tables and SQL objects",
            "Все видимые таблицы и SQL-объекты",
          )
        : tr("All visible base tables", "Все видимые базовые таблицы"),
      id: "all",
    },
    {
      label: withObjects
        ? tr("Choose tables and SQL objects", "Выбрать таблицы и SQL-объекты")
        : tr("Choose tables", "Выбрать таблицы"),
      id: "selected",
    },
  ]);
  if (!scope) return undefined;
  if (scope.id === "all") return {};
  const view = await inventory();
  try {
    const names = await view.listTables();
    const tables = names.length
      ? await pickMany(tr("Choose tables", "Выбери таблицы"), names)
      : [];
    if (!tables) return undefined;
    if (!withObjects) return tables.length ? { tables } : undefined;
    const refs = await view.listSqlObjects();
    const chosen = refs.length
      ? await pickMany(
          tr("Choose SQL objects", "Выбери SQL-объекты"),
          refs.map(({ name, kind }) => kind + ": " + name),
          true,
        )
      : [];
    if (!chosen) return undefined;
    const objects = chosen.map((index) => refs[index]);
    if (objects.some((entry) => !entry) || (!tables.length && !objects.length))
      return undefined;
    return { tables, objects };
  } finally {
    await view.close();
  }
}

/** Risk-increasing policies require explicit selection after a strict preview. */
export async function importPolicy({ choose, tr, signal }) {
  const change = await choose(
    tr("CBRF 2.0 import policy", "Политика импорта CBRF 2.0"),
    [
      {
        id: "strict",
        label: tr("Keep safe defaults", "Оставить безопасные настройки"),
      },
      {
        id: "advanced",
        label: tr(
          "Review advanced options…",
          "Настроить расширенные параметры…",
        ),
      },
    ],
    signal,
  );
  if (!change) return undefined;
  if (change.id === "strict") return {};
  const definer = await choose(
    tr("Account used by SQL objects", "Учётная запись SQL-объектов"),
    [
      {
        id: "preserve",
        label: tr("Preserve the file’s definer", "Сохранить DEFINER из файла"),
      },
      {
        id: "current-user",
        label: tr(
          "Replace the definer with the connected account",
          "Заменить DEFINER текущей учётной записью",
        ),
        description: tr(
          "Changes whose privileges apply when objects run.",
          "Меняет права, с которыми исполняются объекты.",
        ),
      },
    ],
    signal,
  );
  if (!definer) return undefined;
  const trigger = await choose(
    tr(
      "Existing triggers on destination tables",
      "Существующие триггеры в целевой базе",
    ),
    [
      {
        id: "block",
        label: tr("Block active triggers", "Блокировать активные триггеры"),
      },
      {
        id: "allow",
        label: tr(
          "Allow existing triggers during data import",
          "Разрешить существующие триггеры при импорте строк",
        ),
        description: tr(
          "Triggers may modify additional data.",
          "Триггеры могут изменить другие данные.",
        ),
      },
    ],
    signal,
  );
  if (!trigger) return undefined;
  return { definer: definer.id, allowExistingTriggers: trigger.id === "allow" };
}
