import 'model_utils.dart';

/// 心率区间分布项
class HrZoneDist {
  final int zone;
  final String name;
  final double pct;
  final int seconds;
  const HrZoneDist({required this.zone, required this.name, this.pct = 0, this.seconds = 0});

  factory HrZoneDist.fromJson(Map<String, dynamic> json) => HrZoneDist(
        zone: asInt(json['zone']) ?? 0,
        name: asString(json['name']) ?? '',
        pct: asDouble(json['pct']) ?? 0,
        seconds: asInt(json['seconds']) ?? 0,
      );
}

/// 训练建议（规则引擎输出）
class Suggestion {
  final String type;
  final String level; // good | improve
  final String text;
  const Suggestion({required this.type, required this.level, required this.text});

  factory Suggestion.fromJson(Map<String, dynamic> json) => Suggestion(
        type: asString(json['type']) ?? '',
        level: asString(json['level']) ?? 'improve',
        text: asString(json['text']) ?? '',
      );

  bool get isGood => level == 'good';
}

/// 训练效果解读
class TrainingEffectInfo {
  final String level;
  final String text;
  const TrainingEffectInfo({required this.level, required this.text});

  factory TrainingEffectInfo.fromJson(Map<String, dynamic> json) => TrainingEffectInfo(
        level: asString(json['level']) ?? '',
        text: asString(json['text']) ?? '',
      );
}

/// 单活动智能分析（后端 analysis.js 输出）
class ActivityAnalysis {
  final List<HrZoneDist> hrDistribution;
  final double? decoupling; // 心率漂移%
  final double? paceFadePct; // 后程掉速%
  final double? hrDriftPct; // 后程心率升幅%
  final double? paceCv; // 配速变异系数
  final TrainingEffectInfo? trainingEffect;
  final List<Suggestion> suggestions;

  const ActivityAnalysis({
    this.hrDistribution = const <HrZoneDist>[],
    this.decoupling,
    this.paceFadePct,
    this.hrDriftPct,
    this.paceCv,
    this.trainingEffect,
    this.suggestions = const <Suggestion>[],
  });

  factory ActivityAnalysis.fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> halves = asMap(json['halves']);
    final Map<String, dynamic> te = asMap(json['trainingEffect']);
    return ActivityAnalysis(
      hrDistribution: asMapList(json['hrDistribution']).map(HrZoneDist.fromJson).toList(),
      decoupling: asDouble(json['decoupling']),
      paceFadePct: asDouble(halves['paceFadePct']),
      hrDriftPct: asDouble(halves['hrDriftPct']),
      paceCv: asDouble(json['paceCv']),
      trainingEffect: te.isEmpty ? null : TrainingEffectInfo.fromJson(te),
      suggestions: asMapList(json['suggestions']).map(Suggestion.fromJson).toList(),
    );
  }
}
