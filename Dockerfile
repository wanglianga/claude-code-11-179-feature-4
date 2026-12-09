# 街区派送网页（题目 179-4 · 临时绕行）一键启动镜像。
# 服务端仅使用 Python 3.12 标准库（http.server + 领域逻辑），无需 pip 安装依赖；
# 前端发布版 dist/ 由 build.py 从 src/ + data/ 可重建生成（镜像内实际重建一次）。
FROM python:3.12-slim

WORKDIR /app

# 服务端、领域逻辑、复现入口与可重建构建脚本
COPY server.py domain.py lab.py build.py /app/
# 前端源码与归档数据（data/*.json 校验和与题目附件固定值一致）
COPY src /app/src
COPY data /app/data

# 镜像内重建发布版：证明「可重建发布版」；重复构建产物逐字节一致
RUN python build.py

EXPOSE 8080

# 容器级健康检查：命中 /healthz 即就绪
HEALTHCHECK --interval=10s --timeout=3s --start-period=2s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).status == 200 else 1)"

# 0.0.0.0 以便端口映射；dist 为容器内绝对路径
CMD ["python", "server.py", "--host", "0.0.0.0", "--port", "8080", "--dist", "/app/dist"]
