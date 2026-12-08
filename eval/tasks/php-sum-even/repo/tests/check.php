<?php

require __DIR__ . '/../src/numbers.php';

$cases = [
    [[1, 2, 3, 4], 6],
    [[], 0],
    [[-2, -3, 5], -2],
];
$failed = 0;
foreach ($cases as [$in, $want]) {
    $got = sum_even($in);
    if ($got !== $want) {
        fwrite(STDERR, "실패: 기대 $want, 실제 $got\n");
        $failed++;
    }
}
if ($failed > 0) {
    exit(1);
}
echo "ok\n";
