import http from 'k6/http';
import { check } from 'k6';

export const options = { vus: 5, duration: '300s' };

export default function () {
  const res = http.get(`http://127.0.0.1:3000/api/orders/1/receipt`);
  check(res, { 'status 200': (r) => r.status === 200 });
}
