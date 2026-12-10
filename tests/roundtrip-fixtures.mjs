export const roundTripDdl = [
  "CREATE TABLE rt_parent (id INT NOT NULL PRIMARY KEY, label VARCHAR(100) NOT NULL) ENGINE=InnoDB",
  "CREATE TABLE rt_child (id BIGINT UNSIGNED NOT NULL PRIMARY KEY, parent_id INT NOT NULL, score DECIMAL(20,6) NOT NULL, label VARCHAR(100) NOT NULL, CONSTRAINT rt_fk_parent FOREIGN KEY (parent_id) REFERENCES rt_parent(id)) ENGINE=InnoDB",
  "CREATE TABLE rt_audit (child_id BIGINT UNSIGNED NOT NULL, phase INT NOT NULL, PRIMARY KEY (child_id, phase)) ENGINE=InnoDB",
];
export const seedRoundTrip = [
  "INSERT INTO rt_parent VALUES (1, 'Родитель 日本語')",
  "INSERT INTO rt_child VALUES (9007199254740993, 1, 123456789012.123456, 'Проверка 日本語')",
  "INSERT INTO rt_audit VALUES (9007199254740993, 99)",
];
export const roundTripObjects = [
  "CREATE FUNCTION rt_score(n DECIMAL(20,6)) RETURNS DECIMAL(20,6) DETERMINISTIC NO SQL RETURN n + 1.000001",
  "CREATE PROCEDURE rt_accumulate(IN n INT, OUT doubled INT, INOUT running INT) BEGIN SET doubled = n * 2; SET running = running + doubled; END",
  "CREATE VIEW rt_detail AS SELECT id, rt_score(score) AS adjusted, label FROM rt_child",
  "CREATE VIEW rt_labels AS SELECT label, adjusted FROM rt_detail",
  "CREATE TRIGGER rt_before_a BEFORE INSERT ON rt_child FOR EACH ROW SET NEW.score = NEW.score + 1",
  "CREATE TRIGGER rt_before_b BEFORE INSERT ON rt_child FOR EACH ROW SET NEW.score = NEW.score * 2",
  "CREATE TRIGGER rt_audit_a AFTER INSERT ON rt_child FOR EACH ROW INSERT INTO rt_audit (child_id, phase) VALUES (NEW.id, 1)",
  "CREATE TRIGGER rt_audit_b AFTER INSERT ON rt_child FOR EACH ROW INSERT INTO rt_audit (child_id, phase) VALUES (NEW.id, 2)",
];

export const roundTripRefs = [
  { kind: "view", name: "rt_detail" },
  { kind: "view", name: "rt_labels" },
  { kind: "function", name: "rt_score" },
  { kind: "procedure", name: "rt_accumulate" },
  ...["rt_before_a", "rt_before_b", "rt_audit_a", "rt_audit_b"].map((name) => ({
    kind: "trigger",
    name,
  })),
];
