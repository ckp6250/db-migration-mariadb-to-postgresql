CREATE OR REPLACE FUNCTION public.func_goshen_get_available_hours(vpersonid character varying, vdate date, vtype character varying)
RETURNS numeric
LANGUAGE plpgsql
AS $function$
DECLARE
    vhours numeric(10, 1);
    vyear text DEFAULT EXTRACT(YEAR FROM vdate)::integer::text;
    vbeginday date DEFAULT make_date(EXTRACT(YEAR FROM vdate)::integer, 1, 1);
BEGIN
    IF vtype = 'C' THEN
        SELECT sum(lasthours)
        INTO vhours
        FROM (
            SELECT goshen_begin.special_begin - goshen_begin.special_used AS lasthours
            FROM goshen_begin
            WHERE goshen_begin."year" = vyear
              AND goshen_begin.meno = vpersonid

            UNION ALL

            SELECT -goshen_leave_class.elapsed_hour AS lasthours
            FROM goshen_leave_class
            WHERE goshen_leave_class.leave_4 = vpersonid
              AND goshen_leave_class.leave_status IN ('6', '4')
              AND goshen_leave_class.leave_5 BETWEEN vbeginday AND vdate
              AND goshen_leave_class.leave_8 = 'C'
        ) a;
    ELSE
        SELECT sum(lasthours)
        INTO vhours
        FROM (
            SELECT goshen_begin.comp_time_begin - goshen_begin.comp_time_used AS lasthours
            FROM goshen_begin
            WHERE goshen_begin."year" = vyear
              AND goshen_begin.meno = vpersonid

            UNION ALL

            SELECT goshen_extend_class.elapsed_hour AS lasthours
            FROM goshen_extend_class
            WHERE goshen_extend_class.ext_work_8 = '1'
              AND goshen_extend_class.ext_work_status IN ('6', '4')
              AND goshen_extend_class.ext_work_4 = vpersonid
              AND goshen_extend_class.ext_work_5 BETWEEN vbeginday AND vdate

            UNION ALL

            SELECT goshen_extend_unlimit.elapsed_hour AS lasthours
            FROM goshen_extend_unlimit
            WHERE goshen_extend_unlimit.ext_work_8 = '1'
              AND goshen_extend_unlimit.ext_work_status IN ('6', '4')
              AND goshen_extend_unlimit.ext_work_4 = vpersonid
              AND goshen_extend_unlimit.ext_work_5 BETWEEN vbeginday AND vdate

            UNION ALL

            SELECT -goshen_leave_class.elapsed_hour AS lasthours
            FROM goshen_leave_class
            WHERE goshen_leave_class.leave_8 = 'U'
              AND goshen_leave_class.leave_status IN ('6', '4')
              AND goshen_leave_class.leave_4 = vpersonid
              AND goshen_leave_class.leave_5 BETWEEN vbeginday AND vdate
        ) a;
    END IF;

    RETURN COALESCE(vhours, 0.0);
END;
$function$;

DO $$
DECLARE
    routine_kind "char";
BEGIN
    SELECT p.prokind
    INTO routine_kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'proc_goshen_調休進發存表'
      AND p.proargtypes = '1043 1082 1082 23'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public."proc_goshen_調休進發存表"(character varying, date, date, integer);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public."proc_goshen_調休進發存表"(character varying, date, date, integer);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public."proc_goshen_調休進發存表"(vpersonid character varying, vbdate date, vldate date, vtype integer)
RETURNS TABLE("序" numeric, "部門" character varying, "代碼" character varying, "姓名" character varying, "日期" character varying, "加班事由" character varying, "時間帶" character varying, "進" numeric, "發" numeric, "存" numeric, "備註" character varying, autoinc_id numeric)
LANGUAGE plpgsql
AS $function$
DECLARE
    vyear integer DEFAULT EXTRACT(YEAR FROM vbdate)::integer;
    memolist varchar(1024) DEFAULT '';
BEGIN
    IF vpersonid = '' THEN
        SELECT string_agg(meno::text, ',')
        INTO memolist
        FROM (
            SELECT goshen_extend_class.ext_work_4 AS meno
            FROM goshen_extend_class
            WHERE goshen_extend_class.ext_work_8 = '1'
              AND goshen_extend_class.ext_work_5 BETWEEN vbdate AND vldate
            GROUP BY goshen_extend_class.ext_work_4

            UNION

            SELECT goshen_leave_class.leave_4 AS meno
            FROM goshen_leave_class
            WHERE goshen_leave_class.leave_8 = 'U'
              AND goshen_leave_class.leave_5 BETWEEN vbdate AND vldate
            GROUP BY goshen_leave_class.leave_4
        ) a;
    END IF;

    DROP TABLE IF EXISTS temp_goshen_調休;
    CREATE TEMPORARY TABLE temp_goshen_調休 (
        "部門" varchar(100),
        "代碼" varchar(100),
        "姓名" varchar(100),
        "日期" varchar(100),
        "加班事由" varchar(100),
        "時間帶" varchar(100),
        "進" numeric(6,2),
        "發" numeric(6,2),
        "存" numeric(6,2),
        "備註" varchar(100),
        sort_order integer
    ) ON COMMIT DROP;

    INSERT INTO temp_goshen_調休 ("部門", "代碼", "姓名", "日期", "加班事由", "存", "進", "發", sort_order)
    SELECT
        comdepartment.cname,
        goshen_memb.meno,
        goshen_memb."name",
        CONCAT(goshen_begin."year", '-01-01'),
        '上期結餘',
        CASE
            WHEN to_char(vbdate, 'MM-DD') = '01-01'
                THEN goshen_begin.comp_time_begin - goshen_begin.comp_time_used
            ELSE func_goshen_get_available_hours(goshen_memb.meno, vbdate - 1, 'U')
        END,
        0,
        0,
        0
    FROM goshen_begin
    INNER JOIN goshen_memb ON goshen_begin.meno = goshen_memb.meno
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE goshen_begin."year" = vyear::text
      AND (
          CASE
              WHEN vpersonid = '' THEN
                  (goshen_begin.comp_time_begin - goshen_begin.comp_time_used) <> 0
                  OR goshen_begin.meno::text = ANY(string_to_array(COALESCE(memolist, ''), ','))
              ELSE
                  goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      );

    DROP TABLE IF EXISTS temp_goshen_調休2;
    CREATE TEMPORARY TABLE temp_goshen_調休2 ON COMMIT DROP AS
    SELECT
        comdepartment.cname AS "部門",
        goshen_memb.meno AS "代碼",
        goshen_memb."name" AS "姓名"
    FROM goshen_memb
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE (
        CASE
            WHEN vpersonid = '' THEN
                goshen_memb.meno::text = ANY(string_to_array(COALESCE(memolist, ''), ','))
            ELSE
                goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
        END
    )
    AND NOT goshen_memb."name" IN (
        SELECT t."姓名" FROM temp_goshen_調休 AS t
    );

    INSERT INTO temp_goshen_調休 ("部門", "代碼", "姓名", "日期", "加班事由", "存", "進", "發", sort_order)
    SELECT
        t2."部門",
        t2."代碼",
        t2."姓名",
        CONCAT(vyear, '-01-01'),
        '上期結餘',
        0,
        0,
        0,
        0
    FROM temp_goshen_調休2 AS t2;

    INSERT INTO temp_goshen_調休 ("部門", "代碼", "姓名", "日期", "加班事由", "時間帶", "進", "備註", "發", "存", sort_order)
    SELECT
        comdepartment.cname,
        goshen_memb.meno,
        goshen_memb."name",
        goshen_extend_class.ext_work_5::varchar,
        goshen_extend_class.ext_work_9,
        CONCAT(goshen_extend_class.ext_work_6, '-', goshen_extend_class.ext_work_7),
        CASE WHEN goshen_extend_class.ext_work_status = '6' THEN goshen_extend_class.elapsed_hour ELSE 0 END,
        CASE WHEN goshen_extend_class.ext_work_status = '5' THEN goshen_extend_class.rejection_reason ELSE '' END,
        0,
        0,
        1
    FROM goshen_extend_class
    INNER JOIN goshen_memb ON goshen_extend_class.ext_work_4 = goshen_memb.meno
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE goshen_extend_class.ext_work_8 = '1'
      AND (
          CASE
              WHEN vpersonid = '' THEN true
              ELSE goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      )
      AND goshen_extend_class.ext_work_5 BETWEEN vbdate AND vldate;

    INSERT INTO temp_goshen_調休 ("部門", "代碼", "姓名", "日期", "加班事由", "時間帶", "進", "備註", "發", "存", sort_order)
    SELECT
        comdepartment.cname,
        goshen_memb.meno,
        goshen_memb."name",
        goshen_extend_unlimit.ext_work_5::varchar,
        goshen_extend_unlimit.ext_work_9,
        CONCAT(goshen_extend_unlimit.ext_work_6, '-', goshen_extend_unlimit.ext_work_7),
        CASE WHEN goshen_extend_unlimit.ext_work_status = '6' THEN goshen_extend_unlimit.elapsed_hour ELSE 0 END,
        CASE WHEN goshen_extend_unlimit.ext_work_status = '5' THEN goshen_extend_unlimit.rejection_reason ELSE '' END,
        0,
        0,
        1
    FROM goshen_extend_unlimit
    INNER JOIN goshen_memb ON goshen_extend_unlimit.ext_work_4 = goshen_memb.meno
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE goshen_extend_unlimit.ext_work_8 = '1'
      AND (
          CASE
              WHEN vpersonid = '' THEN true
              ELSE goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      )
      AND goshen_extend_unlimit.ext_work_5 BETWEEN vbdate AND vldate;

    INSERT INTO temp_goshen_調休 ("部門", "代碼", "姓名", "日期", "加班事由", "時間帶", "發", "備註", "進", "存", sort_order)
    SELECT
        comdepartment.cname,
        goshen_memb.meno,
        goshen_memb."name",
        goshen_leave_class.leave_5::varchar,
        goshen_leave_class.reason,
        CONCAT(
            func_goshen_get_time_by_listno(goshen_leave_class.leave_6, 1),
            '-',
            func_goshen_get_time_by_listno(goshen_leave_class.leave_7, 2)
        ),
        CASE WHEN goshen_leave_class.leave_status = '6' THEN goshen_leave_class.elapsed_hour ELSE 0 END,
        CASE
            WHEN goshen_leave_class.leave_status = '5' THEN goshen_leave_class.rejection_reason
            ELSE
                CASE
                    WHEN goshen_leave_class.leave_13 - goshen_leave_class.leave_5 <> 0
                        THEN CONCAT('連休至', goshen_leave_class.leave_13)
                    ELSE ''
                END
        END,
        0,
        0,
        2
    FROM goshen_leave_class
    INNER JOIN goshen_memb ON goshen_leave_class.leave_4 = goshen_memb.meno
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE goshen_leave_class.leave_8 = 'U'
      AND (
          CASE
              WHEN vpersonid = '' THEN true
              ELSE goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      )
      AND goshen_leave_class.leave_5 BETWEEN vbdate AND vldate;

    DROP TABLE IF EXISTS temp_goshen_調休3;
    CREATE TEMPORARY TABLE temp_goshen_調休3 ON COMMIT DROP AS
    SELECT
        (row_number() OVER person_order)::numeric AS "序",
        t."部門",
        t."代碼",
        t."姓名",
        t."日期",
        t."加班事由",
        t."時間帶",
        t."進",
        t."發",
        round(
            sum(
                CASE
                    WHEN t."加班事由" = '上期結餘' THEN COALESCE(t."存", 0)
                    ELSE COALESCE(t."進", 0) - COALESCE(t."發", 0)
                END
            ) OVER person_order,
            2
        ) AS "存",
        t."備註",
        row_number() OVER ()::numeric AS autoinc_id
    FROM temp_goshen_調休 AS t
    WINDOW person_order AS (
        PARTITION BY t."代碼"
        ORDER BY t."部門", t."代碼", t."日期"::date, t.sort_order, t."加班事由", COALESCE(t."時間帶", '')
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    )
    ORDER BY t."部門", t."代碼", t."日期"::date, t.sort_order, t."加班事由", COALESCE(t."時間帶", '');

    IF vtype = 1 THEN
        RETURN QUERY
        SELECT *
        FROM temp_goshen_調休3;
    ELSE
        INSERT INTO goshen_begin ("year", meno, special_begin, comp_time_begin)
        SELECT
            (vyear + 1)::text,
            meno,
            sum(special_begin),
            sum(comp_time_begin)
        FROM (
            SELECT
                goshen_begin.meno,
                goshen_begin.special_begin,
                0.00 AS comp_time_begin
            FROM goshen_begin
            WHERE goshen_begin."year" = (vyear + 1)::text

            UNION ALL

            SELECT
                temp_goshen_調休3."代碼" AS meno,
                0 AS special_begin,
                sum(
                    CASE
                        WHEN temp_goshen_調休3."加班事由" = '上期結餘' THEN round(temp_goshen_調休3."存", 2)
                        ELSE temp_goshen_調休3."進" - temp_goshen_調休3."發"
                    END
                ) AS comp_time_begin
            FROM temp_goshen_調休3
            GROUP BY temp_goshen_調休3."代碼"
        ) a
        GROUP BY meno
        ON CONFLICT ("year", meno) DO UPDATE
        SET
            special_begin = EXCLUDED.special_begin,
            comp_time_begin = EXCLUDED.comp_time_begin;

        RETURN;
    END IF;
END;
$function$;
