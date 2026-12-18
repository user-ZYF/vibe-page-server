import type { NextFunction, RequestHandler } from 'express';

/**
 * 请求串行化中间件
 * @param field 串行键字段名
 */
export function serialBy(field: string): RequestHandler {
  // key -> nextFn[]
  const queues = new Map<string, NextFunction[]>();

  return (req, res, next) => {
    const key = req.body?.[field];
    // 键名无效，直接放行
    if (typeof key !== 'string' || !key) {
      next();
      return;
    }

    let queue = queues.get(key);
    if (!queue) {
      queue = [];
      queues.set(key, queue);
    }
    queue.push(next);

    // 队首请求直接放行
    if (queue.length === 1) {
      next();
    }

    // 防release重复执行
    let released = false;
    // 上一个请求结束，处理队列中的下一个请求
    const done = () => {
      if (released) return;
      released = true;
      const i = queue.indexOf(next);
      if (i < 0) return;
      // 请求结束，出队
      queue.splice(i, 1);
      // 连接不正常断开时，i可能不为0，需要跳过
      if (i === 0) {
        // 移交队首
        const nxt = queue[0];
        if (nxt) {
          nxt();
        } else {
          queues.delete(key);
        }
      }
    };
    res.on('finish', done);
    res.on('close', done);
  };
}
