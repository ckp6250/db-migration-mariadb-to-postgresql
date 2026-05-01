DO $$
DECLARE
    routine_kind "char";
BEGIN
    SELECT p.prokind
    INTO routine_kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'proc_goshen_特休進發存表'
      AND p.proargtypes = '1043 1082 1082'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public."proc_goshen_特休進發存表"(character varying, date, date);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public."proc_goshen_特休進發存表"(character varying, date, date);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public."proc_goshen_特休進發存表"(vpersonid character varying, vbdate date, vldate date)
RETURNS TABLE(
    "序" numeric,
    "部門" character varying,
    "姓名" character varying,
    "日期" character varying,
    "特休事由" character varying,
    "時間帶" character varying,
    "進" numeric,
    "發" numeric,
    "存" numeric,
    "申請日期" character varying,
    "備註" character varying,
    autoinc_id numeric
)
LANGUAGE plpgsql
AS $function$
DECLARE
    vyear integer DEFAULT EXTRACT(YEAR FROM vbdate)::integer;
    memolist text DEFAULT '';
BEGIN
    IF vpersonid = '' THEN
        SELECT string_agg(DISTINCT goshen_leave_class.leave_4::text, ',')
        INTO memolist
        FROM goshen_leave_class
        WHERE goshen_leave_class.leave_8 = 'C'
          AND goshen_leave_class.leave_5 BETWEEN vbdate AND vldate;
    END IF;

    DROP TABLE IF EXISTS temp_goshen_特休;
    CREATE TEMPORARY TABLE temp_goshen_特休 (
        "部門" varchar(100),
        "姓名" varchar(100),
        "日期" varchar(100),
        "特休事由" varchar(100),
        "時間帶" varchar(100),
        "進" numeric(6,2),
        "發" numeric(6,2),
        "存" numeric(6,2),
        "申請日期" varchar(100),
        "備註" varchar(100),
        sort_order integer
    ) ON COMMIT DROP;

    INSERT INTO temp_goshen_特休 ("部門", "姓名", "日期", "特休事由", "存", "進", "發", sort_order)
    SELECT
        comdepartment.cname,
        goshen_memb."name",
        CONCAT(goshen_begin."year", '-01-01'),
        '上期結餘',
        CASE
            WHEN to_char(vbdate, 'MM-DD') = '01-01'
                THEN goshen_begin.special_begin - goshen_begin.special_used
            ELSE func_goshen_get_available_hours(goshen_memb.meno, vbdate - 1, 'C')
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
                  (goshen_begin.special_begin - goshen_begin.special_used) <> 0
                  OR goshen_begin.meno::text = ANY(string_to_array(COALESCE(memolist, ''), ','))
              ELSE
                  goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      );

    DROP TABLE IF EXISTS temp_goshen_特休2;
    CREATE TEMPORARY TABLE temp_goshen_特休2 ON COMMIT DROP AS
    SELECT
        comdepartment.cname AS "部門",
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
        SELECT t."姓名" FROM temp_goshen_特休 AS t
    );

    INSERT INTO temp_goshen_特休 ("部門", "姓名", "日期", "特休事由", "存", "進", "發", sort_order)
    SELECT
        t2."部門",
        t2."姓名",
        CONCAT(vyear, '-01-01'),
        '上期結餘',
        0,
        0,
        0,
        0
    FROM temp_goshen_特休2 AS t2;

    INSERT INTO temp_goshen_特休 ("部門", "姓名", "日期", "特休事由", "時間帶", "發", "備註", "進", "存", "申請日期", sort_order)
    SELECT
        comdepartment.cname,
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
        date(goshen_leave_class.leave_2)::varchar,
        1
    FROM goshen_leave_class
    INNER JOIN goshen_memb ON goshen_leave_class.leave_4 = goshen_memb.meno
    INNER JOIN comdepartment ON goshen_memb.dpna = comdepartment.departid
    WHERE goshen_leave_class.leave_8 = 'C'
      AND (
          CASE
              WHEN vpersonid = '' THEN true
              ELSE goshen_memb."name"::text = ANY(string_to_array(vpersonid, ','))
          END
      )
      AND goshen_leave_class.leave_5 BETWEEN vbdate AND vldate;

    RETURN QUERY
    SELECT
        (row_number() OVER person_order)::numeric AS "序",
        t."部門",
        t."姓名",
        t."日期",
        t."特休事由",
        t."時間帶",
        t."進",
        t."發",
        round(
            sum(
                CASE
                    WHEN t."特休事由" = '上期結餘' THEN COALESCE(t."存", 0)
                    ELSE COALESCE(t."進", 0) - COALESCE(t."發", 0)
                END
            ) OVER person_order,
            2
        ) AS "存",
        t."申請日期",
        t."備註",
        row_number() OVER ()::numeric AS autoinc_id
    FROM temp_goshen_特休 AS t
    WINDOW person_order AS (
        PARTITION BY t."姓名"
        ORDER BY t."部門", t."姓名", t."日期"::date, t.sort_order, t."特休事由", COALESCE(t."時間帶", '')
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    )
    ORDER BY t."部門", t."姓名", t."日期"::date, t.sort_order, t."特休事由", COALESCE(t."時間帶", '');
END;
$function$;
