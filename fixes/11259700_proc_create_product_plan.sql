DO $$
DECLARE
    routine_kind "char";
BEGIN
    SELECT p.prokind
    INTO routine_kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'proc_CreateProductPlan'
      AND p.proargtypes = '1043'::oidvector;

    IF routine_kind = 'p' THEN
        DROP PROCEDURE public."proc_CreateProductPlan"(character varying);
    ELSIF routine_kind = 'f' THEN
        DROP FUNCTION public."proc_CreateProductPlan"(character varying);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public."proc_CreateProductPlan"(vdate character varying)
RETURNS TABLE(
    "所屬類別" character varying,
    "生產日期" character varying,
    "受入" character varying,
    "背番號" character varying,
    "H01" integer,
    "H02" integer,
    "H03" integer,
    "H04" integer,
    "H05" integer,
    "H06" integer,
    "H07" integer,
    "H08" integer,
    "H09" integer,
    "H10" integer,
    "H11" integer,
    "H12" integer,
    "H13" integer,
    "合信件號" character varying
)
LANGUAGE plpgsql
AS $function$
DECLARE
    xdate date DEFAULT COALESCE(NULLIF(vdate, '')::date, CURRENT_DATE);
BEGIN
    CREATE TEMPORARY TABLE tmp_create_product_plan ON COMMIT DROP AS
    SELECT
        gpl.group_name::varchar AS "所屬類別",
        d272.v_date::varchar(10) AS "生產日期",
        d272.area1::varchar AS "受入",
        d272.cno::varchar AS "背番號",
        SUM(CASE WHEN d272.v_no = '01' THEN d272.qty ELSE 0 END)::integer AS "H01",
        SUM(CASE WHEN d272.v_no = '02' THEN d272.qty ELSE 0 END)::integer AS "H02",
        SUM(CASE WHEN d272.v_no = '03' THEN d272.qty ELSE 0 END)::integer AS "H03",
        SUM(CASE WHEN d272.v_no = '04' THEN d272.qty ELSE 0 END)::integer AS "H04",
        SUM(CASE WHEN d272.v_no = '05' THEN d272.qty ELSE 0 END)::integer AS "H05",
        SUM(CASE WHEN d272.v_no = '06' THEN d272.qty ELSE 0 END)::integer AS "H06",
        SUM(CASE WHEN d272.v_no = '07' THEN d272.qty ELSE 0 END)::integer AS "H07",
        SUM(CASE WHEN d272.v_no = '08' THEN d272.qty ELSE 0 END)::integer AS "H08",
        SUM(CASE WHEN d272.v_no = '09' THEN d272.qty ELSE 0 END)::integer AS "H09",
        SUM(CASE WHEN d272.v_no = '10' THEN d272.qty ELSE 0 END)::integer AS "H10",
        SUM(CASE WHEN d272.v_no = '11' THEN d272.qty ELSE 0 END)::integer AS "H11",
        SUM(CASE WHEN d272.v_no = '12' THEN d272.qty ELSE 0 END)::integer AS "H12",
        SUM(CASE WHEN d272.v_no = '13' THEN d272.qty ELSE 0 END)::integer AS "H13",
        MAX(d520.item)::varchar AS "合信件號"
    FROM public.d272
    INNER JOIN public.d520
        ON d272.cust_citem_kd_service_cno = d520.cust_citem_kd_service_cno
    INNER JOIN public.goshen_production_group_memb AS gpm
        ON d272.cno = gpm.memb_no
    INNER JOIN public.goshen_production_group_list AS gpl
        ON gpm.group_no = gpl.group_no
    WHERE d272.cust = 'KZ'
      AND d272.v_date = xdate
      AND COALESCE(d272.v_no, '') <> ''
    GROUP BY
        gpl.group_no,
        gpl.group_name,
        d272.v_date,
        d272.area1,
        d272.cno;

    DELETE FROM public.goshen_production_plan AS plan
    USING (
        SELECT DISTINCT
            t."生產日期"::date AS plan_date,
            t."受入" AS receiving_factory,
            t."背番號" AS plan_cust_id
        FROM tmp_create_product_plan AS t
    ) AS old_plan
    WHERE plan.plan_date = old_plan.plan_date
      AND plan."Receiving_Factory" = old_plan.receiving_factory
      AND plan.plan_cust_id = old_plan.plan_cust_id;

    WITH unpivoted AS (
        SELECT t."生產日期"::date AS plan_date, t."受入" AS receiving_factory, '01'::varchar AS list_no, t."背番號" AS plan_cust_id, t."H01" AS plan_num, t."合信件號" AS part FROM tmp_create_product_plan AS t WHERE t."H01" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '02'::varchar, t."背番號", t."H02", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H02" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '03'::varchar, t."背番號", t."H03", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H03" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '04'::varchar, t."背番號", t."H04", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H04" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '05'::varchar, t."背番號", t."H05", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H05" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '06'::varchar, t."背番號", t."H06", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H06" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '07'::varchar, t."背番號", t."H07", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H07" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '08'::varchar, t."背番號", t."H08", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H08" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '09'::varchar, t."背番號", t."H09", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H09" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '10'::varchar, t."背番號", t."H10", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H10" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '11'::varchar, t."背番號", t."H11", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H11" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '12'::varchar, t."背番號", t."H12", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H12" > 0
        UNION ALL
        SELECT t."生產日期"::date, t."受入", '13'::varchar, t."背番號", t."H13", t."合信件號" FROM tmp_create_product_plan AS t WHERE t."H13" > 0
    ),
    deduped AS (
        SELECT DISTINCT ON (plan_date, receiving_factory, plan_cust_id, list_no)
            plan_date,
            receiving_factory,
            list_no,
            plan_cust_id,
            plan_num,
            part
        FROM unpivoted
        ORDER BY plan_date, receiving_factory, plan_cust_id, list_no, part
    )
    INSERT INTO public.goshen_production_plan (
        plan_date,
        "Receiving_Factory",
        list_no,
        plan_cust_id,
        plan_num,
        part,
        master_key,
        plankey,
        autoinc_id
    )
    SELECT
        rows.plan_date,
        rows.receiving_factory,
        rows.list_no,
        rows.plan_cust_id,
        rows.plan_num,
        rows.part,
        concat(rows.plan_date, rows.receiving_factory, rows.plan_cust_id, rows.list_no),
        concat(rows.plan_date, rows.receiving_factory, rows.plan_cust_id, rows.part),
        COALESCE((SELECT MAX(plan.autoinc_id) FROM public.goshen_production_plan AS plan), 0)
            + ROW_NUMBER() OVER (ORDER BY rows.plan_date, rows.receiving_factory, rows.plan_cust_id, rows.list_no)
    FROM deduped AS rows;

    RETURN QUERY
    SELECT
        t."所屬類別",
        t."生產日期",
        t."受入",
        t."背番號",
        t."H01",
        t."H02",
        t."H03",
        t."H04",
        t."H05",
        t."H06",
        t."H07",
        t."H08",
        t."H09",
        t."H10",
        t."H11",
        t."H12",
        t."H13",
        t."合信件號"
    FROM tmp_create_product_plan AS t
    ORDER BY t."所屬類別", t."受入", t."背番號", t."合信件號";
END;
$function$;

COMMENT ON FUNCTION public."proc_CreateProductPlan"(character varying) IS '產出生產計晝';
