<?php

require __DIR__ . '/../src/cart.php';

$failed = 0;
function expect_equal($want, $got, string $name): void
{
    global $failed;
    if (abs($want - $got) > 0.0001) {
        fwrite(STDERR, "실패: $name — 기대 $want, 실제 $got\n");
        $failed++;
    }
}

expect_equal(30.0, total([['price' => 10, 'qty' => 3]], 0), '할인 없음');
expect_equal(90.0, total([['price' => 50, 'qty' => 2]], 10), '10% 할인');
expect_equal(0.0, total([], 50), '빈 장바구니');
if ($failed > 0) {
    exit(1);
}
echo "ok\n";
