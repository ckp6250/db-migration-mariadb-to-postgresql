DO $$
DECLARE
    routine_kind "char";
BEGIN
    SELECT p.prokind
    INTO routine_kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'proc_overtime_merge'
      AND p.proargtypes = '1082 1082'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public.proc_overtime_merge(date, date);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public.proc_overtime_merge(date, date);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.proc_overtime_merge(start_date date, end_date date)
RETURNS TABLE(
    "單位" text,
    "員工編號" text,
    "姓名" text,
    "日期" text,
    "加班時段" text,
    "時數" numeric,
    "國定假日" text,
    "班別" text,
    "加班模式" text,
    "星期" text,
    "累計時數" numeric,
    "不含假日累計時數" numeric,
    "T134" numeric,
    "T167" numeric,
    "T267" numeric,
    "T1" numeric,
    "X134" numeric,
    "X167" numeric,
    "X267" numeric,
    "X1" numeric
)
LANGUAGE plpgsql
AS $function$
BEGIN
    DROP TABLE IF EXISTS pg_temp.proc_overtime_merge_result;

    CREATE TEMPORARY TABLE proc_overtime_merge_result ON COMMIT DROP AS
    WITH raw_overtime AS (
        SELECT
            concat(m.dpna, '.', d.cname) AS department,
            e.ext_work_4::text AS employee_id,
            m."name"::text AS employee_name,
            e.ext_work_5 + 1 AS work_date,
            concat(e.ext_work_6, '-', e.ext_work_7) AS overtime_period,
            COALESCE(e.elapsed_hour, 0)::numeric AS hours,
            EXISTS (
                SELECT 1
                FROM public.comholiday AS h
                WHERE h.date = e.ext_work_5
                  AND h.isclosed = false
                  AND h.is_public_holiday
            ) AS is_public_holiday,
            c.class_name::text AS class_name,
            '過量加班'::text AS overtime_mode
        FROM public.goshen_extend_unlimit AS e
        JOIN public.goshen_memb AS m ON e.ext_work_4 = m.meno
        JOIN public.comdepartment AS d ON m.dpna = d.departid
        JOIN public.goshen_class AS c ON e.class_no = c.class_no
        WHERE e.ext_work_5 BETWEEN start_date - 1 AND end_date - 1
          AND e.ext_work_status IN ('4', '6')
          AND e.ext_work_8 = '2'

        UNION ALL

        SELECT
            concat(m.dpna, '.', d.cname) AS department,
            e.ext_work_4::text AS employee_id,
            m."name"::text AS employee_name,
            e.ext_work_5 + 1 AS work_date,
            concat(e.ext_work_6, '-', e.ext_work_7) AS overtime_period,
            COALESCE(e.elapsed_hour, 0)::numeric AS hours,
            EXISTS (
                SELECT 1
                FROM public.comholiday AS h
                WHERE h.date = e.ext_work_5
                  AND h.isclosed = false
                  AND h.is_public_holiday
            ) AS is_public_holiday,
            c.class_name::text AS class_name,
            '正常加班'::text AS overtime_mode
        FROM public.goshen_extend_class AS e
        JOIN public.goshen_memb AS m ON e.ext_work_4 = m.meno
        JOIN public.comdepartment AS d ON m.dpna = d.departid
        JOIN public.goshen_class AS c ON e.class_no = c.class_no
        WHERE e.ext_work_5 BETWEEN start_date - 1 AND end_date - 1
          AND e.ext_work_status IN ('4', '6')
          AND e.ext_work_8 = '2'
    ),
    daily_overtime AS (
        SELECT
            min(department) AS department,
            employee_id,
            min(employee_name) AS employee_name,
            work_date,
            string_agg(overtime_period, E'\r\n' ORDER BY overtime_period) AS overtime_period,
            sum(hours) AS hours,
            bool_or(is_public_holiday) AS is_public_holiday,
            min(class_name) AS class_name,
            min(overtime_mode) AS overtime_mode,
            CASE
                WHEN EXISTS (
                    SELECT 1
                    FROM public.comholiday AS h
                    WHERE h.date = work_date - 1
                      AND h.isclosed = false
                )
                 AND EXTRACT(ISODOW FROM work_date) NOT IN (6, 7)
                    THEN '假日'
                WHEN EXTRACT(ISODOW FROM work_date) = 1 THEN '週一'
                WHEN EXTRACT(ISODOW FROM work_date) = 2 THEN '週二'
                WHEN EXTRACT(ISODOW FROM work_date) = 3 THEN '週三'
                WHEN EXTRACT(ISODOW FROM work_date) = 4 THEN '週四'
                WHEN EXTRACT(ISODOW FROM work_date) = 5 THEN '週五'
                WHEN EXTRACT(ISODOW FROM work_date) = 6 THEN '週六'
                ELSE '週日'
            END AS weekday_name
        FROM raw_overtime
        GROUP BY employee_id, work_date
    ),
    numbered AS (
        SELECT
            row_number() OVER (ORDER BY department, employee_id, work_date) AS row_seq,
            daily_overtime.*
        FROM daily_overtime
    ),
    cumulative AS (
        SELECT
            numbered.*,
            sum(hours) OVER (
                PARTITION BY employee_id
                ORDER BY work_date, row_seq
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS cumulative_hours,
            sum(
                CASE
                    WHEN weekday_name IN ('週六', '週日', '假日') OR is_public_holiday THEN 0
                    ELSE hours
                END
            ) OVER (
                PARTITION BY employee_id
                ORDER BY work_date, row_seq
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS non_holiday_cumulative_hours
        FROM numbered
    ),
    prepared AS (
        SELECT
            cumulative.*,
            greatest(0::numeric, non_holiday_cumulative_hours - hours) AS previous_non_holiday_hours
        FROM cumulative
    ),
    calculated AS (
        SELECT
            row_seq,
            department,
            employee_id,
            employee_name,
            work_date,
            overtime_period,
            hours,
            CASE WHEN is_public_holiday THEN 'Ｖ' ELSE '' END AS public_holiday_label,
            class_name,
            overtime_mode,
            weekday_name,
            cumulative_hours,
            non_holiday_cumulative_hours,
            CASE
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                 AND non_holiday_cumulative_hours <= 46
                    THEN least(hours, 2)
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                    THEN greatest(0::numeric, least(46 - previous_non_holiday_hours, hours, 2))
                WHEN weekday_name IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                    THEN least(hours, 2)
                WHEN is_public_holiday
                    THEN greatest(0::numeric, least(hours - greatest(least(hours, 8), 8), 2))
                ELSE 0::numeric
            END AS t134,
            CASE
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                 AND non_holiday_cumulative_hours <= 46
                    THEN hours - least(hours, 2)
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                    THEN 0::numeric
                WHEN weekday_name IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                    THEN least(hours - least(hours, 2), 6)
                WHEN is_public_holiday
                    THEN greatest(0::numeric, hours - greatest(least(hours, 8), 8) - greatest(0::numeric, least(hours - greatest(least(hours, 8), 8), 2)))
                ELSE 0::numeric
            END AS t167_base,
            CASE
                WHEN weekday_name IN ('週六', '週日', '假日')
                 AND NOT is_public_holiday
                    THEN greatest(0::numeric, hours - least(hours, 2) - least(hours - least(hours, 2), 6))
                ELSE 0::numeric
            END AS t267,
            CASE
                WHEN is_public_holiday THEN greatest(least(hours, 8), 8)
                ELSE 0::numeric
            END AS t1,
            previous_non_holiday_hours
        FROM prepared
    ),
    allocated AS (
        SELECT
            row_seq,
            department,
            employee_id,
            employee_name,
            work_date,
            overtime_period,
            hours,
            public_holiday_label,
            class_name,
            overtime_mode,
            weekday_name,
            cumulative_hours,
            non_holiday_cumulative_hours,
            t134,
            CASE
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND public_holiday_label <> 'Ｖ'
                 AND non_holiday_cumulative_hours > 46
                    THEN CASE
                        WHEN previous_non_holiday_hours + t134 >= 46 THEN 0::numeric
                        ELSE greatest(0::numeric, least(hours - t134, 46 - previous_non_holiday_hours - t134))
                    END
                ELSE t167_base
            END AS t167,
            t267,
            t1
        FROM calculated
    ),
    rated AS (
        SELECT
            allocated.*,
            CASE
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND public_holiday_label <> 'Ｖ'
                 AND non_holiday_cumulative_hours > 46
                    THEN CASE
                        WHEN t134 + t167 >= 2 THEN 0::numeric
                        ELSE least(hours - t134, 2 - t134)
                    END
                ELSE 0::numeric
            END AS x134,
            CASE
                WHEN weekday_name NOT IN ('週六', '週日', '假日')
                 AND public_holiday_label <> 'Ｖ'
                 AND non_holiday_cumulative_hours > 46
                    THEN hours - t134 - t167 - CASE
                        WHEN t134 + t167 >= 2 THEN 0::numeric
                        ELSE least(hours - t134, 2 - t134)
                    END
                ELSE 0::numeric
            END AS x167,
            0::numeric AS x267,
            0::numeric AS x1
        FROM allocated
    ),
    result_rows AS (
        SELECT
            department,
            employee_id,
            employee_name,
            work_date::text AS display_date,
            overtime_period,
            hours,
            public_holiday_label,
            class_name,
            overtime_mode,
            weekday_name,
            cumulative_hours,
            non_holiday_cumulative_hours,
            t134,
            t167,
            t267,
            t1,
            x134,
            x167,
            x267,
            x1,
            1 AS sort_kind,
            row_seq,
            work_date
        FROM rated

        UNION ALL

        SELECT
            department,
            employee_id,
            ''::text,
            '個人小計',
            ''::text,
            sum(hours),
            ''::text,
            ''::text,
            ''::text,
            ''::text,
            max(cumulative_hours),
            max(non_holiday_cumulative_hours),
            sum(t134),
            sum(t167),
            sum(t267),
            sum(t1),
            sum(x134),
            sum(x167),
            sum(x267),
            sum(x1),
            2,
            max(row_seq),
            NULL::date
        FROM rated
        GROUP BY department, employee_id

        UNION ALL

        SELECT
            department,
            max(employee_id),
            ''::text,
            '部門小計',
            ''::text,
            sum(hours),
            ''::text,
            ''::text,
            ''::text,
            ''::text,
            0::numeric,
            0::numeric,
            sum(t134),
            sum(t167),
            sum(t267),
            sum(t1),
            sum(x134),
            sum(x167),
            sum(x267),
            sum(x1),
            3,
            max(row_seq),
            NULL::date
        FROM rated
        GROUP BY department

        UNION ALL

        SELECT
            max(department),
            max(employee_id),
            ''::text,
            '總計',
            ''::text,
            sum(hours),
            ''::text,
            ''::text,
            ''::text,
            ''::text,
            0::numeric,
            0::numeric,
            sum(t134),
            sum(t167),
            sum(t267),
            sum(t1),
            sum(x134),
            sum(x167),
            sum(x267),
            sum(x1),
            4,
            max(row_seq),
            NULL::date
        FROM rated
    )
    SELECT
        CASE WHEN display_date IN ('個人小計', '部門小計', '總計') THEN '' ELSE substring(department FROM 7) END AS "單位",
        CASE WHEN display_date IN ('個人小計', '部門小計', '總計') THEN '' ELSE employee_id END AS "員工編號",
        employee_name AS "姓名",
        display_date AS "日期",
        overtime_period AS "加班時段",
        hours AS "時數",
        public_holiday_label AS "國定假日",
        class_name AS "班別",
        overtime_mode AS "加班模式",
        weekday_name AS "星期",
        cumulative_hours AS "累計時數",
        non_holiday_cumulative_hours AS "不含假日累計時數",
        t134 AS "T134",
        t167 AS "T167",
        t267 AS "T267",
        t1 AS "T1",
        x134 AS "X134",
        x167 AS "X167",
        x267 AS "X267",
        x1 AS "X1",
        department AS _department_sort,
        employee_id AS _employee_sort,
        sort_kind AS _sort_kind,
        work_date AS _work_date_sort
    FROM result_rows
    ORDER BY department, employee_id, sort_kind, work_date NULLS LAST;

    DELETE FROM public."Report_overtime_merge";

    INSERT INTO public."Report_overtime_merge" (
        "員工編號", "T134", "T167", "T267", "T1", "X134", "X167", "x267", "X1"
    )
    SELECT
        r."員工編號"::varchar(6),
        sum(r."T134"),
        sum(r."T167"),
        sum(r."T267"),
        sum(r."T1"),
        sum(r."X134"),
        sum(r."X167"),
        sum(r."X267"),
        sum(r."X1")
    FROM proc_overtime_merge_result AS r
    WHERE r."員工編號" <> ''
    GROUP BY r."員工編號";

    RETURN QUERY
    SELECT
        r."單位",
        r."員工編號",
        r."姓名",
        r."日期",
        r."加班時段",
        r."時數",
        r."國定假日",
        r."班別",
        r."加班模式",
        r."星期",
        r."累計時數",
        r."不含假日累計時數",
        r."T134",
        r."T167",
        r."T267",
        r."T1",
        r."X134",
        r."X167",
        r."X267",
        r."X1"
    FROM proc_overtime_merge_result AS r
    ORDER BY r._department_sort, r._employee_sort, r._sort_kind, r._work_date_sort NULLS LAST;
END;
$function$;
