/*
 * SPDX-FileCopyrightText: na2na-p
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { classifyMigration, classifyStatement } from '../../../scripts/migration-safety.mjs';

type QueryRunner = { query: (sql: string) => Promise<{ indisvalid: boolean }[]> };

describe('migration-safety', () => {
	describe('旧バージョンを動かしたまま適用できるマイグレーション', () => {
		test('NULL を許すカラムの追加', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "following" ADD "requestId" character varying(512)');
					await queryRunner.query('COMMENT ON COLUMN "following"."requestId" IS \'id of Follow Activity.\'');
				}
				async down(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "following" DROP COLUMN "requestId"');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});

		test('DEFAULT つきの NOT NULL カラムの追加', () => {
			expect(classifyStatement('ALTER TABLE "meta" ADD "timeout" integer NOT NULL DEFAULT \'60000\'').safe).toBe(true);
		});

		test('新しく作ったテーブルは、そのマイグレーションの中でどう変更してもよい', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('CREATE TABLE "channel_muting" ("id" character varying(32) NOT NULL, "userId" character varying(32) NOT NULL)');
					await queryRunner.query('CREATE UNIQUE INDEX "IDX_a" ON "channel_muting" ("userId")');
					await queryRunner.query('ALTER TABLE "channel_muting" ADD CONSTRAINT "FK_a" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});

		test('追加したカラムへの値の埋め込みと制約', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "note" ADD "channelId" character varying(32)');
					await queryRunner.query('UPDATE "note" SET "channelId" = NULL WHERE "channelId" = \'\'');
					await queryRunner.query('ALTER TABLE "note" ADD CONSTRAINT "FK_b" FOREIGN KEY ("channelId") REFERENCES "channel"("id")');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});

		test('同じ名前で作り直すインデックスの削除', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('DROP INDEX "IDX_birthday"');
					await queryRunner.query('CREATE INDEX "IDX_birthday" ON "user_profile" ("birthday")');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});

		test('追加したカラムへの、サブクエリを使った値の埋め込み', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "note" ADD "channelId" character varying(32)');
					await queryRunner.query('UPDATE "note" SET "channelId" = (SELECT "id" FROM "channel" WHERE "channel"."userId" = "note"."userId") WHERE "channelId" IS NULL');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});

		test('up() から呼ばれるメソッドの中の、識別子だけが動的な SQL', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await this.ensureValidIndex(queryRunner, 'IDX_c', 'note_favorite', 'noteId');
				}
				async ensureValidIndex(queryRunner: QueryRunner, indexName: string, tableName: string, columnName: string) {
					const existing = await queryRunner.query(`SELECT indisvalid FROM pg_index WHERE relname = '${indexName}'`);
					if (existing.length === 0) {
						await queryRunner.query(`CREATE INDEX CONCURRENTLY "${indexName}" ON "${tableName}" ("${columnName}")`);
					}
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(true);
		});
	});

	describe('旧バージョンを止めてから適用すべきマイグレーション', () => {
		test.each([
			['カラムの削除', 'ALTER TABLE "user" DROP COLUMN "isVerified"'],
			['カラムの改名', 'ALTER TABLE "user" RENAME COLUMN "name" TO "displayName"'],
			['テーブルの改名', 'ALTER TABLE "user_group" RENAME TO "group"'],
			['テーブルの削除', 'DROP TABLE "user_group"'],
			['型の変更', 'ALTER TABLE "user" ALTER COLUMN "name" TYPE character varying(1024)'],
			['NOT NULL の付与', 'ALTER TABLE "user" ALTER COLUMN "name" SET NOT NULL'],
			['DEFAULT の削除', 'ALTER TABLE "user" ALTER COLUMN "name" DROP DEFAULT'],
			['DEFAULT のない NOT NULL カラムの追加', 'ALTER TABLE "user" ADD "token" character varying(16) NOT NULL'],
			['既存カラムへの UNIQUE インデックス', 'CREATE UNIQUE INDEX "IDX_d" ON "user" ("token")'],
			['既存カラムへの制約追加', 'ALTER TABLE "user" ADD CONSTRAINT "UQ_e" UNIQUE ("token")'],
			['既存データの書き換え', 'UPDATE "user" SET "name" = \'\''],
			['既存データの削除', 'DELETE FROM "user" WHERE "isDeleted" = true'],
			['複数のアクションのうち 1 つが削除', 'ALTER TABLE "user" ADD "a" integer, DROP COLUMN "b"'],
			['制約名を省いた UNIQUE 制約の追加', 'ALTER TABLE "user" ADD UNIQUE ("token")'],
			['制約名を省いた主キーの追加', 'ALTER TABLE "user" ADD PRIMARY KEY ("token")'],
			['制約名を省いた CHECK 制約の追加', 'ALTER TABLE "user" ADD CHECK ("followersCount" >= 0)'],
			['制約名を省いた外部キーの追加', 'ALTER TABLE "user" ADD FOREIGN KEY ("avatarId") REFERENCES "drive_file"("id")'],
			['制約の削除', 'ALTER TABLE "user" DROP CONSTRAINT "UQ_e"'],
			['作り直さないインデックスの削除', 'DROP INDEX "IDX_d"'],
			['1 つの文字列に書かれた複数の文', 'ALTER TABLE "a" ADD "x" integer; DROP TABLE "b"'],
			['サブクエリの後ろで既存カラムを書き換える UPDATE', 'UPDATE "user" SET "token" = (SELECT "token" FROM "access_token" WHERE "userId" = "user"."id"), "name" = \'\''],
			['エスケープされた改行の後ろにある NOT NULL', 'ALTER TABLE "user" ADD "token" character varying(16)\nNOT NULL'],
		])('%s', (_, sql) => {
			expect(classifyStatement(sql).safe).toBe(false);
		});

		test('安全な文と危険な文が混ざっていれば、全体として危険と判定する', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "user" ADD "displayName" character varying(128)');
					await queryRunner.query('ALTER TABLE "user" DROP COLUMN "name"');
				}
			}

			const verdict = classifyMigration(new Migration());
			expect(verdict.safe).toBe(false);
			expect(verdict.statements.map(statement => statement.safe)).toEqual([true, false]);
		});
	});

	describe('判別できない書き方は安全と判定しない', () => {
		test('SQL 全体が変数で渡されている', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					const sql = 'ALTER TABLE "user" ADD "a" integer';
					await queryRunner.query(sql);
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('SQL の先頭が動的に組み立てられている', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					const verb = 'DROP';
					await queryRunner.query(`${verb} TABLE "user"`);
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('カラム定義の一部が動的に組み立てられている', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					const constraint = 'NOT NULL';
					await queryRunner.query(`ALTER TABLE "user" ADD "a" integer ${constraint}`);
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('クラスの外の関数へ QueryRunner を渡している', () => {
			const dropLegacyTable = (queryRunner: QueryRunner) => queryRunner.query('DROP TABLE "legacy"');
			class Migration {
				async up(queryRunner: QueryRunner) {
					await queryRunner.query('ALTER TABLE "user" ADD "a" integer');
					await dropLegacyTable(queryRunner);
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('文字列の連結で SQL を組み立てている', () => {
			class Migration {
				async up(queryRunner: QueryRunner) {
					const rest = ', DROP COLUMN "b"';
					await queryRunner.query('ALTER TABLE "user" ADD "a" integer' + rest);
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('SQL を書かずに QueryRunner の API でスキーマを変えている', () => {
			class Migration {
				async up(queryRunner: QueryRunner & { dropColumn: (table: string, column: string) => Promise<void> }) {
					await queryRunner.dropColumn('user', 'name');
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});

		test('SQL が 1 つも読み取れない', () => {
			class Migration {
				async up() {
					// 何もしない
				}
			}

			expect(classifyMigration(new Migration()).safe).toBe(false);
		});
	});
});
