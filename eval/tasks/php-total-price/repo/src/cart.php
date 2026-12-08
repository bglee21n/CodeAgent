<?php

/** @param array<int, array{price: int, qty: int}> $items */
function total(array $items, int $discountPercent): float
{
    $sum = 0;
    foreach ($items as $item) {
        $sum += $item['price'] + $item['qty'];
    }
    return $sum - $discountPercent;
}
