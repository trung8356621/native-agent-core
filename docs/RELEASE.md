# Release

1. `npm test` và `npm run lint`
2. `npm pack` và cài vào consumer tạm bên ngoài repo
3. Kiểm tra không có secret
4. Commit
5. Tag `v0.1.0` chỉ khi regression PASS
6. Push branch và tag lên repository private

Không publish npm public.

Rollback consumer: cài lại tag trước.
