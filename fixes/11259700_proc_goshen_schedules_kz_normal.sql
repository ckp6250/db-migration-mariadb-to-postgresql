DO $$
DECLARE
    routine_kind "char";
BEGIN
    SELECT p.prokind
    INTO routine_kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'proc_goshen_schedules_KZ_正常件'
      AND p.proargtypes = '1043 1043 1043'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public."proc_goshen_schedules_KZ_正常件"(character varying, character varying, character varying);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public."proc_goshen_schedules_KZ_正常件"(character varying, character varying, character varying);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public."proc_goshen_schedules_KZ_正常件"(
    cust character varying,
    key1 character varying,
    key3 character varying
)
RETURNS TABLE(
    item character varying,
    citem character varying,
    cno character varying,
    cust character varying,
    "type" character varying,
    kd smallint,
    sp character varying,
    service smallint,
    cust_citem_kd_service_cno character varying,
    i01 numeric, i02 numeric, i03 numeric, i04 numeric, i05 numeric, i06 numeric, i07 numeric, i08 numeric,
    i09 numeric, i10 numeric, i11 numeric, i12 numeric, i13 numeric, i14 numeric, i15 numeric, i16 numeric,
    i17 numeric, i18 numeric, i19 numeric, i20 numeric, i21 numeric, i22 numeric, i23 numeric, i24 numeric,
    i25 numeric, i26 numeric, i27 numeric, i28 numeric, i29 numeric, i30 numeric, i31 numeric,
    area1 character varying,
    f01 numeric, f02 numeric, f03 numeric, f04 numeric, f05 numeric, f06 numeric, f07 numeric, f08 numeric,
    f09 numeric, f10 numeric, f11 numeric, f12 numeric, f13 numeric, f14 numeric, f15 numeric, f16 numeric,
    f17 numeric, f18 numeric, f19 numeric, f20 numeric, f21 numeric, f22 numeric, f23 numeric, f24 numeric,
    f25 numeric, f26 numeric, f27 numeric, f28 numeric, f29 numeric, f30 numeric, f31 numeric,
    f32 numeric,
    f33 numeric,
    f34 numeric,
    "name" character varying,
    sumi numeric,
    sumf numeric
)
LANGUAGE sql
STABLE
AS $function$
WITH params AS (
    SELECT
        $1::varchar AS cust,
        $2::varchar AS key1,
        $3::varchar AS key3,
        to_char(($2 || '-01')::date + INTERVAL '1 month', 'YYYY-MM') AS next1month,
        to_char(($2 || '-01')::date + INTERVAL '2 months', 'YYYY-MM') AS next2month,
        to_char(($2 || '-01')::date + INTERVAL '3 months', 'YYYY-MM') AS next3month,
        to_char(CURRENT_DATE, 'YYYY-MM') AS thismonth,
        CASE WHEN $3 = '1' THEN 1::numeric ELSE 0::numeric END AS include_forecast
),
base AS (
    SELECT
        d520.item,
        d520.citem,
        d520.cno,
        d520.cust,
        d520."type",
        d520.kd,
        d520.sp,
        d520.service,
        d520.cust_citem_kd_service_cno
    FROM d520
    JOIN params p ON p.cust = d520.cust
    WHERE d520."type" <> ''
      AND d520.service = 0
      AND d520.kd = 0
      AND d520."type" <> '國瑞大車'
),
d272_agg AS (
    SELECT
        d272.cust_citem_kd_service_cno,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 1), 0)::numeric AS i01,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 2), 0)::numeric AS i02,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 3), 0)::numeric AS i03,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 4), 0)::numeric AS i04,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 5), 0)::numeric AS i05,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 6), 0)::numeric AS i06,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 7), 0)::numeric AS i07,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 8), 0)::numeric AS i08,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 9), 0)::numeric AS i09,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 10), 0)::numeric AS i10,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 11), 0)::numeric AS i11,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 12), 0)::numeric AS i12,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 13), 0)::numeric AS i13,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 14), 0)::numeric AS i14,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 15), 0)::numeric AS i15,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 16), 0)::numeric AS i16,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 17), 0)::numeric AS i17,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 18), 0)::numeric AS i18,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 19), 0)::numeric AS i19,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 20), 0)::numeric AS i20,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 21), 0)::numeric AS i21,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 22), 0)::numeric AS i22,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 23), 0)::numeric AS i23,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 24), 0)::numeric AS i24,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 25), 0)::numeric AS i25,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 26), 0)::numeric AS i26,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 27), 0)::numeric AS i27,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 28), 0)::numeric AS i28,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 29), 0)::numeric AS i29,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 30), 0)::numeric AS i30,
        COALESCE(SUM(d272.qty) FILTER (WHERE EXTRACT(DAY FROM d272.v_date + INTERVAL '1 day')::int = 31), 0)::numeric AS i31,
        COALESCE((ARRAY_AGG(d272.area1 ORDER BY d272.autoinc_id))[1], '') AS area1
    FROM d272
    JOIN params p ON p.cust = d272.cust
    WHERE d272.v_yearmonth = p.key1
      AND d272.service = 0
      AND d272.kd = 0
      AND d272.qty <> 0
    GROUP BY d272.cust_citem_kd_service_cno
),
d294_agg AS (
    SELECT
        d294.cust_citem_kd_service_cno,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 1), 0)::numeric AS f01,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 2), 0)::numeric AS f02,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 3), 0)::numeric AS f03,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 4), 0)::numeric AS f04,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 5), 0)::numeric AS f05,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 6), 0)::numeric AS f06,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 7), 0)::numeric AS f07,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 8), 0)::numeric AS f08,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 9), 0)::numeric AS f09,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 10), 0)::numeric AS f10,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 11), 0)::numeric AS f11,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 12), 0)::numeric AS f12,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 13), 0)::numeric AS f13,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 14), 0)::numeric AS f14,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 15), 0)::numeric AS f15,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 16), 0)::numeric AS f16,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 17), 0)::numeric AS f17,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 18), 0)::numeric AS f18,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 19), 0)::numeric AS f19,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 20), 0)::numeric AS f20,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 21), 0)::numeric AS f21,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 22), 0)::numeric AS f22,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 23), 0)::numeric AS f23,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 24), 0)::numeric AS f24,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 25), 0)::numeric AS f25,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 26), 0)::numeric AS f26,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 27), 0)::numeric AS f27,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 28), 0)::numeric AS f28,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 29), 0)::numeric AS f29,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 30), 0)::numeric AS f30,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.key1 AND d294.service = 0 AND d294.kd = 0 AND d294.mark = false AND EXTRACT(DAY FROM d294.v_date + INTERVAL '1 day')::int = 31), 0)::numeric AS f31,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.next1month AND ((p.key1 = p.thismonth AND d294.mark IS NOT NULL) OR (p.key1 <> p.thismonth AND d294.mark = true))), 0)::numeric AS f32,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.next2month), 0)::numeric AS f33,
        COALESCE(SUM(d294.qty) FILTER (WHERE d294.v_yearmonth = p.next3month), 0)::numeric AS f34
    FROM d294
    JOIN params p ON p.cust = d294.cust
    WHERE d294.qty <> 0
      AND d294.v_yearmonth BETWEEN p.key1 AND p.next3month
    GROUP BY d294.cust_citem_kd_service_cno
),
joined AS (
    SELECT
        b.item,
        b.citem,
        b.cno,
        b.cust,
        b."type",
        b.kd,
        b.sp,
        b.service,
        b.cust_citem_kd_service_cno,
        COALESCE(i.i01, 0) AS i01, COALESCE(i.i02, 0) AS i02, COALESCE(i.i03, 0) AS i03, COALESCE(i.i04, 0) AS i04,
        COALESCE(i.i05, 0) AS i05, COALESCE(i.i06, 0) AS i06, COALESCE(i.i07, 0) AS i07, COALESCE(i.i08, 0) AS i08,
        COALESCE(i.i09, 0) AS i09, COALESCE(i.i10, 0) AS i10, COALESCE(i.i11, 0) AS i11, COALESCE(i.i12, 0) AS i12,
        COALESCE(i.i13, 0) AS i13, COALESCE(i.i14, 0) AS i14, COALESCE(i.i15, 0) AS i15, COALESCE(i.i16, 0) AS i16,
        COALESCE(i.i17, 0) AS i17, COALESCE(i.i18, 0) AS i18, COALESCE(i.i19, 0) AS i19, COALESCE(i.i20, 0) AS i20,
        COALESCE(i.i21, 0) AS i21, COALESCE(i.i22, 0) AS i22, COALESCE(i.i23, 0) AS i23, COALESCE(i.i24, 0) AS i24,
        COALESCE(i.i25, 0) AS i25, COALESCE(i.i26, 0) AS i26, COALESCE(i.i27, 0) AS i27, COALESCE(i.i28, 0) AS i28,
        COALESCE(i.i29, 0) AS i29, COALESCE(i.i30, 0) AS i30, COALESCE(i.i31, 0) AS i31,
        COALESCE(i.area1, '') AS area1,
        COALESCE(f.f01, 0) * p.include_forecast AS f01, COALESCE(f.f02, 0) * p.include_forecast AS f02,
        COALESCE(f.f03, 0) * p.include_forecast AS f03, COALESCE(f.f04, 0) * p.include_forecast AS f04,
        COALESCE(f.f05, 0) * p.include_forecast AS f05, COALESCE(f.f06, 0) * p.include_forecast AS f06,
        COALESCE(f.f07, 0) * p.include_forecast AS f07, COALESCE(f.f08, 0) * p.include_forecast AS f08,
        COALESCE(f.f09, 0) * p.include_forecast AS f09, COALESCE(f.f10, 0) * p.include_forecast AS f10,
        COALESCE(f.f11, 0) * p.include_forecast AS f11, COALESCE(f.f12, 0) * p.include_forecast AS f12,
        COALESCE(f.f13, 0) * p.include_forecast AS f13, COALESCE(f.f14, 0) * p.include_forecast AS f14,
        COALESCE(f.f15, 0) * p.include_forecast AS f15, COALESCE(f.f16, 0) * p.include_forecast AS f16,
        COALESCE(f.f17, 0) * p.include_forecast AS f17, COALESCE(f.f18, 0) * p.include_forecast AS f18,
        COALESCE(f.f19, 0) * p.include_forecast AS f19, COALESCE(f.f20, 0) * p.include_forecast AS f20,
        COALESCE(f.f21, 0) * p.include_forecast AS f21, COALESCE(f.f22, 0) * p.include_forecast AS f22,
        COALESCE(f.f23, 0) * p.include_forecast AS f23, COALESCE(f.f24, 0) * p.include_forecast AS f24,
        COALESCE(f.f25, 0) * p.include_forecast AS f25, COALESCE(f.f26, 0) * p.include_forecast AS f26,
        COALESCE(f.f27, 0) * p.include_forecast AS f27, COALESCE(f.f28, 0) * p.include_forecast AS f28,
        COALESCE(f.f29, 0) * p.include_forecast AS f29, COALESCE(f.f30, 0) * p.include_forecast AS f30,
        COALESCE(f.f31, 0) * p.include_forecast AS f31,
        COALESCE(f.f32, 0) AS f32,
        COALESCE(f.f33, 0) AS f33,
        COALESCE(f.f34, 0) AS f34,
        d510."name",
        p.include_forecast
    FROM base b
    CROSS JOIN params p
    LEFT JOIN d272_agg i ON i.cust_citem_kd_service_cno = b.cust_citem_kd_service_cno
    LEFT JOIN d294_agg f ON f.cust_citem_kd_service_cno = b.cust_citem_kd_service_cno
    LEFT JOIN d510 ON d510.cust = b.cust
),
final_rows AS (
    SELECT
        joined.*,
        (i01 + i02 + i03 + i04 + i05 + i06 + i07 + i08 + i09 + i10 + i11 + i12 + i13 + i14 + i15 + i16 + i17 + i18 + i19 + i20 + i21 + i22 + i23 + i24 + i25 + i26 + i27 + i28 + i29 + i30 + i31) AS sumi,
        (f01 + f02 + f03 + f04 + f05 + f06 + f07 + f08 + f09 + f10 + f11 + f12 + f13 + f14 + f15 + f16 + f17 + f18 + f19 + f20 + f21 + f22 + f23 + f24 + f25 + f26 + f27 + f28 + f29 + f30 + f31) AS sumf
    FROM joined
)
SELECT
    item, citem, cno, cust, "type", kd, sp, service, cust_citem_kd_service_cno,
    i01, i02, i03, i04, i05, i06, i07, i08, i09, i10, i11, i12, i13, i14, i15, i16,
    i17, i18, i19, i20, i21, i22, i23, i24, i25, i26, i27, i28, i29, i30, i31,
    area1,
    f01, f02, f03, f04, f05, f06, f07, f08, f09, f10, f11, f12, f13, f14, f15, f16,
    f17, f18, f19, f20, f21, f22, f23, f24, f25, f26, f27, f28, f29, f30, f31,
    f32, f33, f34, "name", sumi, sumf
FROM final_rows
WHERE sumi + ((sumf + f32 + f33 + f34) * include_forecast) > 0
ORDER BY "type", cno, citem;
$function$;
