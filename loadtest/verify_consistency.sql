-- Post-loadtest consistency verification queries (all 5 violation counts MUST be 0).

-- 1. Duplicate active seats (oversell check)
SELECT '1_duplicate_active_seats' AS check_name, COUNT(*) AS violations
FROM (
    SELECT seat_id
    FROM order_items
    WHERE status IN ('LOCKED', 'PAID')
    GROUP BY seat_id
    HAVING COUNT(*) > 1
) dup;

-- 2. Users exceeding 4-ticket per-event quota
SELECT '2_quota_exceeded_users' AS check_name, COUNT(*) AS violations
FROM user_event_quotas
WHERE active_count > 4 OR active_count < 0;

-- 3. Mismatch between locked/sold seats and active order_items
SELECT '3_seat_vs_order_item_mismatch' AS check_name,
       ABS(
           (SELECT COUNT(*) FROM seats WHERE status IN ('LOCKED', 'SOLD')) -
           (SELECT COUNT(*) FROM order_items WHERE status IN ('LOCKED', 'PAID'))
       ) AS violations;

-- 4. Mismatch between user_event_quotas.active_count and actual active order_items
SELECT '4_quota_vs_actual_items_mismatch' AS check_name, COUNT(*) AS violations
FROM (
    SELECT q.user_id, q.event_id, q.active_count, COALESCE(a.cnt, 0) AS actual_cnt
    FROM user_event_quotas q
    LEFT JOIN (
        SELECT o.user_id, o.event_id, COUNT(oi.id) AS cnt
        FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        WHERE oi.status IN ('LOCKED', 'PAID')
        GROUP BY o.user_id, o.event_id
    ) a ON a.user_id = q.user_id AND a.event_id = q.event_id
    WHERE q.active_count != COALESCE(a.cnt, 0)
) m;

-- 5. Pricing & 5% ROUND_HALF_UP service fee integrity on every order
SELECT '5_pricing_integrity_mismatch' AS check_name, COUNT(*) AS violations
FROM orders o
JOIN (
    SELECT order_id, COALESCE(SUM(price), 0) AS item_sum
    FROM order_items
    GROUP BY order_id
) s ON s.order_id = o.id
WHERE o.subtotal != s.item_sum
   OR o.service_fee != ROUND(o.subtotal * 0.05)
   OR o.total_amount != o.subtotal + o.service_fee;
