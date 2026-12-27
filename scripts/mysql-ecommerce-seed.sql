-- MySQL 8 / InnoDB：在已有 users、products、orders、order_items 的测试库中整段执行。
-- 只补缺失记录，不覆盖已有数据。按业务键关联，不要求自增 ID 从 1 开始或连续。

INSERT INTO users (username, email, balance, is_vip, profile)
SELECT s.username, s.email, s.balance, s.is_vip, s.profile
FROM (
    SELECT 'zhangsan' AS username, 'zhangsan@example.com' AS email, 1580.50 AS balance, TRUE AS is_vip,
           JSON_OBJECT('city', '上海', 'tags', JSON_ARRAY('数码控', '摄影'), 'level', 5) AS profile
    UNION ALL SELECT 'lisi_dev', 'lisi@test.cn', 0.00, FALSE,
           JSON_OBJECT('city', '北京', 'github', 'lisi-dev', 'preferences', JSON_OBJECT('theme', 'dark'))
    UNION ALL SELECT 'wangwu_null', NULL, 999999.99, TRUE, NULL
    UNION ALL SELECT 'o''reilly', 'special@char.io', 42.15, FALSE,
           JSON_OBJECT('note', '测试单引号与"双引号"转义')
    UNION ALL SELECT 'emoji_user_🚀', 'rocket@space.dev', 120.00, TRUE,
           JSON_OBJECT('bio', '热爱编程 💻 & 咖啡 ☕')
) AS s
LEFT JOIN users AS u ON u.username = s.username
WHERE u.id IS NULL;

INSERT INTO products (sku, name, price, stock, is_active, description)
SELECT s.sku, s.name, s.price, s.stock, s.is_active, s.description
FROM (
    SELECT 'SKU-1001' AS sku, '机械键盘 Pro (青轴)' AS name, 499.00 AS price, 120 AS stock, 1 AS is_active,
           CONCAT('全键无冲，支持三模连接。', CHAR(10), '第二行：测试换行符在表格和详情弹窗中的展示效果。') AS description
    UNION ALL SELECT 'SKU-1002', '4K 超清显示器 27寸', 2199.99, 35, 1, 'IPS 面板，99% sRGB 色域，支持 Type-C 65W 反向充电。'
    UNION ALL SELECT 'SKU-1003', '人体工学鼠标', 189.50, 0, 0, NULL
    UNION ALL SELECT 'SKU-1004', '极简陶瓷咖啡杯 ☕', 59.90, 500, 1, '容量 350ml，适合程序员日常续命。'
    UNION ALL SELECT 'SKU-1005', '超长标题测试商品 — 用于验证数据库管理软件在列宽不足时是否能正确截断并显示 Tooltip 提示文本',
           0.01, 9999, 1, '测试 0.01 极小金额与超长字段。'
) AS s
LEFT JOIN products AS p ON p.sku = s.sku
WHERE p.id IS NULL;

INSERT INTO orders (order_no, user_id, total_amount, status, remark)
SELECT s.order_no, u.id, s.total_amount, s.status, s.remark
FROM (
    SELECT 'ORD202612270001' AS order_no, 'zhangsan' AS username, 2698.99 AS total_amount,
           'completed' AS status, '请发顺丰，谢谢！' AS remark
    UNION ALL SELECT 'ORD202612270002', 'lisi_dev', 119.80, 'paid', NULL
    UNION ALL SELECT 'ORD202612270003', 'o''reilly', 499.00, 'shipped', '包含特殊字符：<script>alert(1)</script>'
    UNION ALL SELECT 'ORD202612270004', 'emoji_user_🚀', 59.90, 'pending', '🚀 急单，尽快发货'
    UNION ALL SELECT 'ORD202612270005', 'zhangsan', 0.01, 'cancelled', '测试取消订单'
) AS s
JOIN users AS u ON u.username = s.username
LEFT JOIN orders AS o ON o.order_no = s.order_no
WHERE o.id IS NULL;

INSERT INTO order_items (order_id, product_id, quantity, unit_price)
SELECT o.id, p.id, s.quantity, s.unit_price
FROM (
    SELECT 'ORD202612270001' AS order_no, 'SKU-1001' AS sku, 1 AS quantity, 499.00 AS unit_price
    UNION ALL SELECT 'ORD202612270001', 'SKU-1002', 1, 2199.99
    UNION ALL SELECT 'ORD202612270002', 'SKU-1004', 2, 59.90
    UNION ALL SELECT 'ORD202612270003', 'SKU-1001', 1, 499.00
    UNION ALL SELECT 'ORD202612270004', 'SKU-1004', 1, 59.90
    UNION ALL SELECT 'ORD202612270005', 'SKU-1005', 1, 0.01
) AS s
JOIN orders AS o ON o.order_no = s.order_no
JOIN products AS p ON p.sku = s.sku
LEFT JOIN order_items AS i ON i.order_id = o.id AND i.product_id = p.id
WHERE i.id IS NULL;
