import { redirect } from 'next/navigation';

/** 自动寻优入口：默认进入第一个子页面（贝叶斯优化） */
export default function OptimizePage() {
  redirect('/optimize/bayesian');
}
