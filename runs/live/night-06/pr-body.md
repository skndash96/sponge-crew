- Batch order items and product names for customer history instead of querying once per order and once per item. Preserve order and item sorting and empty orders.
- Reduce measured database calls from 42.0 to 3.0 per request for the seeded customer. Median segment p95 fell from 49.73 ms to 5.75 ms (88.4%); throughput increased from 61.2 to 438.8 requests/s. No HTTP failures or control regression were observed.
- Include the reusable k6 workload and comparison evidence.

<!-- fix-publication:272c6b5424182497bb0f3eacd60b6623e5bdbf440b37cf3f6a14673d90b5d524 -->
