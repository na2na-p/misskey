/*
 * SPDX-FileCopyrightText: na2na-p
 * SPDX-License-Identifier: AGPL-3.0-only
 */
// @ts-check

/**
 * マイグレーションが「旧バージョンのコードを動かしたまま適用できるか」を判定する
 *
 * 判定は up() とそこから呼ばれるメソッドに書かれた SQL の文字列照合で行う。
 * 旧バージョンが壊れないと言い切れる文だけを許可し、それ以外はすべて unsafe とする。
 * 見逃すとサービス稼働中にスキーマが壊れるので、判別できない書き方は安全側（unsafe）へ倒す
 */

/** テンプレートリテラルの埋め込み式を置き換える目印 */
const PLACEHOLDER = '\u0000';

/** SQL を文字列で受け取らずにスキーマを変える QueryRunner のメソッド */
const SCHEMA_API_PATTERN = /\.(?:createTable|dropTable|renameTable|addColumn|addColumns|dropColumn|dropColumns|renameColumn|changeColumn|changeColumns|createIndex|dropIndex|createForeignKey|dropForeignKey|createUniqueConstraint|dropUniqueConstraint|createCheckConstraint|dropCheckConstraint|createPrimaryKey|dropPrimaryKey|updatePrimaryKeys|clearTable|clearDatabase|createSchema|dropSchema|createDatabase|dropDatabase)\s*\(/;

/** 識別子（スキーマ修飾つきを含む）にマッチするパターン */
const IDENT = '((?:"[^"]+"|[\\w\\u0000]+)(?:\\.(?:"[^"]+"|[\\w\\u0000]+))?)';

/**
 * @typedef {{ safe: boolean, reason: string, droppedIndex?: string }} Verdict
 * @typedef {{ sql: string, safe: boolean, reason: string }} StatementVerdict
 * @typedef {{ safe: boolean, statements: StatementVerdict[], reasons: string[] }} MigrationVerdict
 */

/**
 * 文字列リテラルを読み取る。テンプレートリテラルの埋め込み式は目印に置き換える
 * @param {string} source
 * @param {number} start 開き引用符の位置
 * @returns {{ value: string, end: number } | null}
 */
function readStringLiteral(source, start) {
	const quote = source[start];
	if (quote !== '`' && quote !== '\'' && quote !== '"') return null;

	let value = '';
	let i = start + 1;
	while (i < source.length) {
		const ch = source[i];
		if (ch === '\\') {
			// 改行などのエスケープは空白として読む。そのまま文字として読むと、前後の語とつながって見落としの原因になる
			const escaped = source[i + 1] ?? '';
			value += /[nrtvf]/.test(escaped) ? ' ' : escaped;
			i += 2;
			continue;
		}
		if (ch === quote) return { value, end: i + 1 };
		if (quote === '`' && ch === '$' && source[i + 1] === '{') {
			// 埋め込み式の中身は読まずに目印へ置き換える
			let depth = 1;
			i += 2;
			while (i < source.length && depth > 0) {
				if (source[i] === '{') depth++;
				else if (source[i] === '}') depth--;
				i++;
			}
			value += PLACEHOLDER;
			continue;
		}
		value += ch;
		i++;
	}
	return null;
}

/**
 * メソッドのソースから `.query(...)` に渡された SQL を取り出す
 * @param {string} source
 * @returns {{ statements: string[], unknown: string[] }}
 */
export function extractStatements(source) {
	/** @type {string[]} */
	const statements = [];
	/** @type {string[]} */
	const unknown = [];

	const schemaApi = source.match(SCHEMA_API_PATTERN);
	if (schemaApi != null) unknown.push(`QueryRunner のスキーマ操作 API を使っている: ${schemaApi[0].trim()}`);

	// クラスの外の関数へ QueryRunner を渡していると、その先で実行される SQL を読めない
	const bodyStart = source.indexOf('{');
	const parameters = source.slice(0, bodyStart).match(/\(([^)]*)\)/)?.[1] ?? '';
	const runnerNames = parameters.split(',').map(parameter => parameter.trim().split(/[\s:=]/)[0]).filter(name => name !== '');
	for (const call of source.slice(bodyStart + 1).matchAll(/([\w$.]+)\s*\(([^()]*)\)/g)) {
		const args = call[2].split(',').map(arg => arg.trim());
		if (runnerNames.some(name => args.includes(name)) && !call[1].startsWith('this.')) {
			unknown.push(`クラスの外の関数へ QueryRunner を渡している: ${call[1]}()`);
		}
	}

	const callPattern = /\.query\s*\(\s*/g;
	let match;
	while ((match = callPattern.exec(source)) != null) {
		const literal = readStringLiteral(source, match.index + match[0].length);
		if (literal == null) {
			unknown.push('query() の第一引数が文字列リテラルではない');
			continue;
		}
		// 文字列の連結などで SQL が続く場合は全体を読めないので判別不能とする
		const rest = source.slice(literal.end).match(/^\s*(.)/);
		if (rest != null && rest[1] !== ')' && rest[1] !== ',') {
			unknown.push('query() の第一引数が単一の文字列リテラルではない');
			continue;
		}
		statements.push(literal.value);
	}

	return { statements, unknown };
}

/**
 * 括弧の外にあるカンマで分割する
 * @param {string} text
 * @returns {string[]}
 */
function splitTopLevel(text) {
	const parts = [];
	let depth = 0;
	let current = '';
	for (const ch of text) {
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
		if (ch === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	if (current.trim() !== '') parts.push(current.trim());
	return parts;
}

/**
 * 括弧の外にある最初のキーワードの手前までを返す
 * @param {string} text
 * @param {string[]} keywords 大文字のキーワード
 * @returns {string}
 */
function cutAtTopLevelKeyword(text, keywords) {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
		else if (depth === 0 && /\s/.test(ch)) {
			const rest = text.slice(i + 1).toUpperCase();
			if (keywords.some(keyword => rest.startsWith(`${keyword} `))) return text.slice(0, i);
		}
	}
	return text;
}

/**
 * 引用符で囲まれた部分の中身を取り除く
 * @param {string} sql
 * @returns {string}
 */
function stripQuoted(sql) {
	return sql.replace(/"[^"]*"/g, '""').replace(/'(?:[^']|'')*'/g, '\'\'');
}

/**
 * 識別子の引用符とスキーマ修飾を外す。埋め込み式を含む場合は null
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function normalizeIdentifier(raw) {
	if (raw == null || raw.includes(PLACEHOLDER)) return null;
	const last = raw.split('.').pop() ?? raw;
	return last.replaceAll('"', '');
}

/**
 * インデックス名を比較用にそろえる。名前が埋め込み式のときは、式の違いまでは見分けられない
 * @param {string} raw
 * @returns {string}
 */
function indexName(raw) {
	return (raw.split('.').pop() ?? raw).replaceAll('"', '');
}

/**
 * 括弧で囲まれたカラム一覧を取り出す
 * @param {string} text
 * @returns {(string | null)[]}
 */
function parseColumnList(text) {
	const match = text.match(/\(([^)]*)\)/);
	if (match == null) return [];
	return splitTopLevel(match[1]).map(column => normalizeIdentifier(column.trim().split(/\s+/)[0]));
}

/**
 * 1 つのマイグレーションの中で新しく作られたテーブルとカラムを覚えておく
 * 新しく作られたものは旧バージョンのコードが触らないので、どう変更しても安全とみなせる
 */
class MigrationScope {
	constructor() {
		/** @type {Set<string>} */
		this.createdTables = new Set();
		/** @type {Map<string, Set<string>>} */
		this.addedColumns = new Map();
		/** @type {Set<string>} */
		this.createdIndexes = new Set();
	}

	/** @param {string | null} table */
	isNewTable(table) {
		return table != null && this.createdTables.has(table);
	}

	/**
	 * @param {string | null} table
	 * @param {string | null} column
	 */
	addColumn(table, column) {
		if (table == null || column == null) return;
		if (!this.addedColumns.has(table)) this.addedColumns.set(table, new Set());
		this.addedColumns.get(table)?.add(column);
	}

	/**
	 * @param {string | null} table
	 * @param {(string | null)[]} columns
	 */
	areNewColumns(table, columns) {
		if (table == null || columns.length === 0) return false;
		const added = this.addedColumns.get(table);
		return columns.every(column => column != null && added?.has(column) === true);
	}
}

/**
 * ALTER TABLE の 1 つのアクションを判定する
 * @param {string} action
 * @param {string | null} table
 * @param {MigrationScope} scope
 * @returns {Verdict}
 */
function classifyAlterAction(action, table, scope) {
	const upper = action.toUpperCase();

	// 制約名を省いた書き方（ADD UNIQUE (...) など）も制約追加として扱う
	if (/^ADD\s+(?:CONSTRAINT|UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|CHECK|EXCLUDE)\b/.test(upper)) {
		// 制約の対象がこのマイグレーションで足したカラムだけなら、旧バージョンの書き込みは影響を受けない
		const body = action.replace(/^ADD\s+(?:CONSTRAINT\s+\S+\s+)?/i, '');
		if (scope.areNewColumns(table, parseColumnList(body))) return { safe: true, reason: '新規カラムへの制約追加' };
		return { safe: false, reason: '既存カラムへの制約追加は旧バージョンの書き込みを拒否し得る' };
	}

	const add = action.match(new RegExp(`^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT}\\s*(.*)$`, 'is'));
	if (add != null) {
		const definition = add[2].toUpperCase();
		const notNull = /\bNOT\s+NULL\b/.test(definition);
		const hasDefault = /\bDEFAULT\b/.test(definition) || /\bGENERATED\b/.test(definition) || /\bSERIAL\b/.test(definition);
		if (notNull && !hasDefault) return { safe: false, reason: 'DEFAULT のない NOT NULL カラムの追加は旧バージョンの INSERT を拒否する' };
		scope.addColumn(table, normalizeIdentifier(add[1]));
		return { safe: true, reason: 'カラム追加' };
	}

	const alterColumn = action.match(new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?${IDENT}\\s+(.*)$`, 'is'));
	if (alterColumn != null) {
		const column = normalizeIdentifier(alterColumn[1]);
		const change = alterColumn[2].toUpperCase();
		if (/^SET\s+DEFAULT\b/.test(change)) return { safe: true, reason: 'DEFAULT の設定' };
		if (/^DROP\s+NOT\s+NULL\b/.test(change)) return { safe: true, reason: 'NOT NULL の解除' };
		if (scope.areNewColumns(table, [column])) return { safe: true, reason: '新規カラムの変更' };
		return { safe: false, reason: `既存カラムの変更: ${change.split(/\s+/).slice(0, 3).join(' ')}` };
	}

	return { safe: false, reason: `旧バージョンと両立しない、または判別できない変更: ${upper.split(/\s+/).slice(0, 3).join(' ')}` };
}

/**
 * SQL 1 文を判定する
 * @param {string} rawSql
 * @param {MigrationScope} scope
 * @returns {Verdict}
 */
function classifyStatementInScope(rawSql, scope) {
	const sql = rawSql.replace(/\s+/g, ' ').trim().replace(/;$/, '').trim();
	const upper = sql.toUpperCase();

	if (sql === '' || sql.startsWith(PLACEHOLDER)) return { safe: false, reason: 'SQL の先頭が動的に組み立てられている' };

	// 埋め込み式は識別子や文字列の中身（引用符の内側）に限って許す。それ以外の位置にあると、文の意味そのものを変えられる
	const unquoted = stripQuoted(sql);
	if (unquoted.includes(PLACEHOLDER)) return { safe: false, reason: '引用符の外に埋め込み式があり、文の内容を確定できない' };
	if (unquoted.includes(';')) return { safe: false, reason: '1 つの文字列に複数の文が含まれている' };

	if (/^SELECT\b/.test(upper)) return { safe: true, reason: '読み取りのみ' };
	if (/^COMMENT\s+ON\b/.test(upper)) return { safe: true, reason: 'コメント' };

	// UNIQUE なインデックスを消すと旧バージョンの ON CONFLICT が失敗するので、削除だけでは安全と言えない。
	// 同じ名前で作り直す場合に限って許し、その確認は全文を読み終えてから行う
	const dropIndex = sql.match(new RegExp(`^DROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?${IDENT}$`, 'i'));
	if (dropIndex != null) return { safe: true, reason: 'インデックスの作り直し', droppedIndex: indexName(dropIndex[1]) };
	if (/^CREATE\s+TYPE\b/.test(upper)) return { safe: true, reason: '型の作成' };
	if (/^ALTER\s+TYPE\s+\S+\s+ADD\s+VALUE\b/.test(upper)) return { safe: true, reason: 'enum への値追加' };
	if (/^CREATE\s+SEQUENCE\b/.test(upper)) return { safe: true, reason: 'シーケンスの作成' };

	const createTable = sql.match(new RegExp(`^CREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT}`, 'i'));
	if (createTable != null) {
		const table = normalizeIdentifier(createTable[1]);
		if (table != null) scope.createdTables.add(table);
		return { safe: true, reason: 'テーブル作成' };
	}

	const createIndex = sql.match(new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${IDENT}\\s+)?ON\\s+(?:ONLY\\s+)?${IDENT}(.*)$`, 'i'));
	if (createIndex != null) {
		if (createIndex[2] != null) scope.createdIndexes.add(indexName(createIndex[2]));
		if (createIndex[1] == null) return { safe: true, reason: 'インデックス作成' };
		const table = normalizeIdentifier(createIndex[3]);
		if (scope.isNewTable(table) || scope.areNewColumns(table, parseColumnList(createIndex[4]))) {
			return { safe: true, reason: '新規テーブル・新規カラムへの UNIQUE インデックス' };
		}
		return { safe: false, reason: '既存カラムへの UNIQUE インデックスは旧バージョンの書き込みを拒否し得る' };
	}

	const alterTable = sql.match(new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${IDENT}\\s+(.*)$`, 'is'));
	if (alterTable != null) {
		const table = normalizeIdentifier(alterTable[1]);
		if (scope.isNewTable(table)) return { safe: true, reason: '新規テーブルの変更' };
		for (const action of splitTopLevel(alterTable[2])) {
			const verdict = classifyAlterAction(action, table, scope);
			if (!verdict.safe) return verdict;
		}
		return { safe: true, reason: '旧バージョンと両立するテーブル変更' };
	}

	const insert = sql.match(new RegExp(`^INSERT\\s+INTO\\s+${IDENT}`, 'i'));
	if (insert != null) {
		if (scope.isNewTable(normalizeIdentifier(insert[1]))) return { safe: true, reason: '新規テーブルへの INSERT' };
		return { safe: false, reason: '既存テーブルへのデータ追加' };
	}

	const update = sql.match(new RegExp(`^UPDATE\\s+(?:ONLY\\s+)?${IDENT}\\s+SET\\s+(.*)$`, 'is'));
	if (update != null) {
		const table = normalizeIdentifier(update[1]);
		if (scope.isNewTable(table)) return { safe: true, reason: '新規テーブルの UPDATE' };
		const assignments = cutAtTopLevelKeyword(update[2], ['WHERE', 'FROM', 'RETURNING']);
		const columns = splitTopLevel(assignments).map(assignment => normalizeIdentifier(assignment.split('=')[0].trim()));
		if (scope.areNewColumns(table, columns)) return { safe: true, reason: '新規カラムへの値の埋め込み' };
		return { safe: false, reason: '既存カラムのデータ書き換え' };
	}

	return { safe: false, reason: `旧バージョンと両立しない、または判別できない文: ${upper.split(/\s+/).slice(0, 3).join(' ')}` };
}

/**
 * SQL 1 文を、それだけで構成されたマイグレーションとして判定する
 * @param {string} sql
 * @returns {StatementVerdict}
 */
export function classifyStatement(sql) {
	return classifyMethodSources([`up(queryRunner) { queryRunner.query(${JSON.stringify(sql)}); }`]).statements[0];
}

/**
 * up() とそこから呼ばれるメソッドのソースを受け取り、マイグレーション全体を判定する
 * @param {string[]} methodSources down() 以外のメソッドのソース
 * @returns {MigrationVerdict}
 */
export function classifyMethodSources(methodSources) {
	const scope = new MigrationScope();
	/** @type {StatementVerdict[]} */
	const verdicts = [];
	/** @type {string[]} */
	const reasons = [];
	/** @type {{ verdict: StatementVerdict, index: string }[]} */
	const droppedIndexes = [];

	for (const source of methodSources) {
		const { statements, unknown } = extractStatements(source);
		reasons.push(...unknown);
		for (const sql of statements) {
			const { droppedIndex, ...verdict } = classifyStatementInScope(sql, scope);
			const readable = sql.replaceAll(PLACEHOLDER, '${…}').replace(/\s+/g, ' ').trim();
			const statementVerdict = { sql: readable.length > 160 ? `${readable.slice(0, 160)}…` : readable, ...verdict };
			verdicts.push(statementVerdict);
			if (droppedIndex != null) droppedIndexes.push({ verdict: statementVerdict, index: droppedIndex });
			if (!verdict.safe) reasons.push(verdict.reason);
		}
	}

	for (const { verdict, index } of droppedIndexes) {
		if (scope.createdIndexes.has(index)) continue;
		verdict.safe = false;
		verdict.reason = '作り直さないインデックス削除は、UNIQUE だった場合に旧バージョンの ON CONFLICT を壊す';
		reasons.push(verdict.reason);
	}

	// SQL が 1 つも読み取れないマイグレーションは、何をしているか分からないので安全とは言えない
	if (verdicts.length === 0 && reasons.length === 0) reasons.push('SQL を 1 つも読み取れなかった');

	return { safe: reasons.length === 0, statements: verdicts, reasons: [...new Set(reasons)] };
}

/**
 * TypeORM が読み込んだマイグレーションのインスタンス（またはクラス）を判定する
 * @param {object | Function} migration
 * @returns {MigrationVerdict}
 */
export function classifyMigration(migration) {
	const prototype = typeof migration === 'function' ? migration.prototype : Object.getPrototypeOf(migration);
	if (prototype == null || typeof prototype.up !== 'function') {
		return { safe: false, statements: [], reasons: ['up() が見つからない'] };
	}

	const methodSources = Object.getOwnPropertyNames(prototype)
		.filter(name => name !== 'constructor' && name !== 'down')
		.map(name => Object.getOwnPropertyDescriptor(prototype, name)?.value)
		.filter(value => typeof value === 'function')
		.map(value => Function.prototype.toString.call(value));

	return classifyMethodSources(methodSources);
}
