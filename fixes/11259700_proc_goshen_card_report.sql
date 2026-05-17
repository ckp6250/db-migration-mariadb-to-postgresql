CREATE OR REPLACE FUNCTION public.func_goshen_time_consuming(
    bdate date,
    start1 character varying,
    ldate date,
    end1 character varying
)
RETURNS character varying
LANGUAGE plpgsql
AS $function$
DECLARE
    start_no integer;
    end_no integer;
    whole_days integer;
    vhour numeric(10, 1);
BEGIN
    IF bdate IS NULL OR ldate IS NULL OR start1 IS NULL OR end1 IS NULL
       OR start1 = '' OR end1 = '' THEN
        RETURN '0.0';
    END IF;

    IF length(start1) = 3 THEN
        start_no := right(start1, 2)::integer;
        end_no := right(end1, 2)::integer;
    ELSE
        start_no := CASE
            WHEN start1 <= '9' THEN start1::integer
            ELSE ascii(start1) - 87
        END;
        end_no := CASE
            WHEN end1 <= '9' THEN end1::integer
            ELSE ascii(end1) - 87
        END;
    END IF;

    whole_days := GREATEST((ldate - bdate) - 1, 0);
    vhour := (
        CASE
            WHEN bdate = ldate THEN end_no - start_no + 1
            ELSE (16 - start_no + 1) + whole_days * 16 + end_no
        END
    ) * 0.5
    - (
        SELECT count(*) * 8
        FROM comholiday
        WHERE (comholiday.date + 1) BETWEEN bdate AND ldate
    );

    RETURN vhour::character varying;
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
      AND p.proname = 'proc_goshen_card_report'
      AND p.proargtypes = '1082 1082'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public.proc_goshen_card_report(date, date);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public.proc_goshen_card_report(date, date);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.proc_goshen_card_report(vbdate date, vldate date)
RETURNS TABLE(
    "日期" character varying,
    "代碼" character varying,
    "姓名" character varying,
    "部門" character varying,
    "班別" character varying,
    "法定上班" character varying,
    "法定下班" character varying,
    "上班" character varying,
    "下班" character varying,
    "公休" character varying,
    "請假" character varying,
    "加班" character varying,
    "出差" character varying,
    "異常" text
)
LANGUAGE plpgsql
AS $function$
BEGIN
    RETURN QUERY
    WITH dates AS (
        SELECT d::date AS work_date
        FROM generate_series(vbdate, vldate, interval '1 day') AS s(d)
    ),
    active_members AS (
        SELECT
            m.meno,
            m."name",
            dpt.cname,
            m.class_no,
            cls."start" AS class_start,
            cls."end" AS class_end
        FROM goshen_memb AS m
        JOIN goshen_class AS cls ON m.class_no = cls.class_no
        JOIN comdepartment AS dpt ON m.dpna = dpt.departid
        WHERE m.isclosed = false
          AND m.card = true
          AND m.meno <> '999999'
    ),
    base AS (
        SELECT
            d.work_date,
            m.meno,
            m."name",
            m.cname,
            m.class_no,
            m.class_start,
            m.class_end
        FROM dates AS d
        CROSS JOIN active_members AS m
    ),
    card_times AS (
        SELECT
            (cl."time" + interval '8 hours')::date AS work_date,
            cl.meno,
            max(CASE WHEN cl.fun = '01' THEN to_char(cl."time" + interval '8 hours', 'HH24:MI') ELSE '' END)::varchar AS punch_in,
            max(CASE WHEN cl.fun IN ('02', '04') THEN to_char(cl."time" + interval '8 hours', 'HH24:MI') ELSE '' END)::varchar AS punch_out
        FROM goshen_card_list AS cl
        JOIN active_members AS m ON m.meno = cl.meno
        WHERE cl.clock_no = '01'
          AND (cl.date2 + 1) BETWEEN vbdate AND vldate
          AND cl.fun IN ('01', '02', '04')
        GROUP BY (cl."time" + interval '8 hours')::date, cl.meno
    ),
    leave_raw AS (
        SELECT
            b.work_date,
            b.meno,
            min(lc.leave_5 + 1) AS hbdate,
            max(lc.leave_13 + 1) AS hldate,
            min(lc.leave_6) AS hbtime,
            max(lc.leave_7) AS hltime,
            string_agg(DISTINCT l.leave_name::text, ',' ORDER BY l.leave_name::text)::varchar AS leave_name,
            sum(lc.elapsed_hour) AS elapsed_hour
        FROM base AS b
        JOIN goshen_leave_class AS lc
          ON lc.leave_4 = b.meno
         AND b.work_date BETWEEN (lc.leave_5 + 1) AND (lc.leave_13 + 1)
         AND lc.leave_status <> '5'
        JOIN goshen_leave AS l ON lc.leave_8 = l.leave_no
        GROUP BY b.work_date, b.meno
    ),
    leave_calc AS (
        SELECT
            lr.work_date,
            lr.meno,
            CASE
                WHEN lr.hbdate = lr.hldate THEN lr.hbtime
                WHEN lr.work_date = lr.hbdate THEN lr.hbtime
                ELSE concat(left(lr.hbtime, 1), '01')
            END::varchar AS begin_time,
            CASE
                WHEN lr.hbdate = lr.hldate THEN lr.hltime
                WHEN lr.work_date = lr.hbdate THEN least(lr.hltime, concat(left(lr.hbtime, 1), '16'))
                WHEN lr.work_date = lr.hldate THEN lr.hltime
                ELSE concat(left(lr.hbtime, 1), '16')
            END::varchar AS end_time,
            CASE
                WHEN lr.hbdate = lr.hldate THEN lr.elapsed_hour
                WHEN lr.work_date = lr.hbdate THEN func_goshen_time_consuming(lr.work_date, lr.hbtime, lr.work_date, least(lr.hltime, concat(left(lr.hbtime, 1), '16')))::numeric
                WHEN lr.work_date = lr.hldate THEN func_goshen_time_consuming(lr.work_date, concat(left(lr.hbtime, 1), '01'), lr.work_date, lr.hltime)::numeric
                ELSE func_goshen_time_consuming(lr.work_date, concat(left(lr.hbtime, 1), '01'), lr.work_date, concat(left(lr.hbtime, 1), '16'))::numeric
            END AS hours,
            lr.leave_name
        FROM leave_raw AS lr
    ),
    leave_info AS (
        SELECT
            lc.work_date,
            lc.meno,
            CASE
                WHEN lc.hours > 0 THEN concat(
                    func_goshen_get_time_by_listno(lc.begin_time, 1),
                    '~',
                    func_goshen_get_time_by_listno(lc.end_time, 2),
                    ' ',
                    lc.leave_name,
                    ' ',
                    lc.hours
                )
                ELSE ''
            END::varchar AS msg
        FROM leave_calc AS lc
    ),
    extend_class AS (
        SELECT
            (ext_work_5 + 1) AS work_date,
            ext_work_4 AS meno,
            concat(min(ext_work_6), '~', max(ext_work_7), ' ', sum(elapsed_hour))::varchar AS msg
        FROM goshen_extend_class
        WHERE (ext_work_5 + 1) BETWEEN vbdate AND vldate
          AND ext_work_status <> '5'
        GROUP BY ext_work_5, ext_work_4
    ),
    extend_unlimit AS (
        SELECT
            (ext_work_5 + 1) AS work_date,
            ext_work_4 AS meno,
            concat(min(ext_work_6), '~', max(ext_work_7), ' ', sum(elapsed_hour))::varchar AS msg
        FROM goshen_extend_unlimit
        WHERE (ext_work_5 + 1) BETWEEN vbdate AND vldate
          AND ext_work_status <> '5'
        GROUP BY ext_work_5, ext_work_4
    ),
    extend_info AS (
        SELECT
            COALESCE(ec.work_date, eu.work_date) AS work_date,
            COALESCE(ec.meno, eu.meno) AS meno,
            concat_ws(E'\r\n', nullif(ec.msg, ''), nullif(eu.msg, ''))::varchar AS msg
        FROM extend_class AS ec
        FULL JOIN extend_unlimit AS eu
          ON ec.work_date = eu.work_date
         AND ec.meno = eu.meno
    ),
    fieldwork_grouped AS (
        SELECT
            b.work_date,
            b.meno,
            fw.fieldwork_9,
            concat(fw.fieldwork_6, '~', fw.fieldwork_7)::varchar AS times,
            sum(fw.elapsed_hour) AS hours
        FROM base AS b
        JOIN goshen_fieldwork_class AS fw
          ON fw.fieldwork_4 = b.meno
         AND b.work_date BETWEEN (fw.fieldwork_5 + 1) AND (fw.fieldwork_19 + 1)
         AND fw.fieldwork_status <> '5'
        GROUP BY b.work_date, b.meno, fw.fieldwork_9, fw.fieldwork_6, fw.fieldwork_7
    ),
    fieldwork_info AS (
        SELECT
            work_date,
            meno,
            concat(string_agg(times::text, '+' ORDER BY fieldwork_9), ' ', string_agg(hours::text, '+' ORDER BY fieldwork_9))::varchar AS msg
        FROM fieldwork_grouped
        GROUP BY work_date, meno
    ),
    enriched AS (
        SELECT
            to_char(b.work_date, 'YYYY-MM-DD')::varchar AS report_date,
            b.meno,
            b."name",
            b.cname,
            b.class_no,
            b.class_start,
            b.class_end,
            COALESCE(ct.punch_in, '')::varchar AS punch_in,
            COALESCE(ct.punch_out, '')::varchar AS punch_out,
            COALESCE(h.memo, '')::varchar AS holiday,
            COALESCE(li.msg, '')::varchar AS leave_msg,
            COALESCE(ei.msg, '')::varchar AS extend_msg,
            COALESCE(fi.msg, '')::varchar AS fieldwork_msg
        FROM base AS b
        LEFT JOIN card_times AS ct ON ct.work_date = b.work_date AND ct.meno = b.meno
        LEFT JOIN comholiday AS h ON (h.date + 1) = b.work_date
        LEFT JOIN leave_info AS li ON li.work_date = b.work_date AND li.meno = b.meno
        LEFT JOIN extend_info AS ei ON ei.work_date = b.work_date AND ei.meno = b.meno
        LEFT JOIN fieldwork_info AS fi ON fi.work_date = b.work_date AND fi.meno = b.meno
    )
    SELECT
        e.report_date AS "日期",
        e.meno AS "代碼",
        e."name" AS "姓名",
        e.cname AS "部門",
        e.class_no AS "班別",
        e.class_start AS "法定上班",
        e.class_end AS "法定下班",
        e.punch_in AS "上班",
        e.punch_out AS "下班",
        e.holiday AS "公休",
        e.leave_msg AS "請假",
        e.extend_msg AS "加班",
        e.fieldwork_msg AS "出差",
        CASE
            WHEN e.leave_msg <> '' THEN ''
            WHEN ((e.punch_in = '' AND e.punch_out <> '') OR (e.punch_in <> '' AND e.punch_out = '')) AND e.fieldwork_msg = '' THEN '1.漏打卡'
            WHEN (e.punch_in = '' AND e.punch_out = '') AND (e.leave_msg = '' AND e.holiday = '' AND e.fieldwork_msg = '') THEN '2.上下班未打卡，無請假或出差單'
            WHEN e.punch_in > '08:23' AND e.leave_msg = '' THEN '3.上班打卡時間超過8:23，沒有假單'
            WHEN e.punch_out > '18:00' AND e.extend_msg = '' THEN '4.下班時間打卡超過18:00，無加班單'
            WHEN e.extend_msg <> '' AND e.punch_out < substr(e.extend_msg, 7, 5) THEN '5.下班時間早於加班單'
            WHEN e.punch_out <> '' AND e.leave_msg <> ''
                 AND (extract(epoch FROM ((e.report_date || ' ' || e.punch_out)::timestamp - (e.report_date || ' ' || substr(e.leave_msg, 1, 5))::timestamp)) / 60) > 60 THEN '6.下班時間晚於請假時間'
            WHEN e.punch_out <> '' AND substr(e.leave_msg, 1, 5) = '13:00' AND e.punch_out < '12:30' THEN '7.下班時間早於請假時間'
            WHEN e.punch_out <> '' AND substr(e.leave_msg, 1, 5) <> '13:00' AND e.punch_out < substr(e.leave_msg, 1, 5) THEN '8.下班時間早於請假時間'
            WHEN e.punch_in <> '' AND substr(e.leave_msg, 7, 5) = '10:20' AND e.punch_in > '10:30' THEN '9.上班時間晚於請假時間'
            WHEN e.holiday <> '' AND (e.punch_in <> '' OR e.punch_out <> '') AND e.punch_in > substr(e.extend_msg, 1, 5) THEN '10.遲到'
            WHEN (e.punch_in = '' AND e.punch_out = '') AND (e.holiday <> '' AND e.extend_msg <> '') THEN '11.假日沒打卡，但有建加班單'
            WHEN e.extend_msg <> '' AND e.punch_out < substr(e.extend_msg, 7, 5) THEN '12.下班時間早於加班單結束時間'
            WHEN e.punch_in <> '' AND e.leave_msg <> ''
                 AND e.punch_in > substr(e.leave_msg, 7, 5)
                 AND substr(e.leave_msg, 7, 5) <> '10:20'
                 AND substr(e.leave_msg, 7, 5) <> '12:30' THEN '13.上班時間晚於請假時間'
            WHEN e.punch_in > '08:23' AND e.punch_out > substr(e.leave_msg, 1, 5) THEN '14.上班時間超過8:23且與假單時間不符。'
            ELSE ''
        END AS "異常"
    FROM enriched AS e
    ORDER BY e.report_date, e.meno;
END;
$function$;
