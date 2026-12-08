<?php

require __DIR__ . '/../src/text.php';

$cases = [
    'hello world' => 'Hello World',
    'hELLO wORLD' => 'Hello World',
    'php' => 'Php',
];
$failed = 0;
foreach ($cases as $in => $want) {
    $got = title_case($in);
    if ($got !== $want) {
        fwrite(STDERR, "실패: '$in' — 기대 '$want', 실제 '$got'\n");
        $failed++;
    }
}
if ($failed > 0) {
    exit(1);
}
echo "ok\n";
