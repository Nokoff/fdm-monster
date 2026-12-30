import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/** Farm fork: each question put to the AI, for the daily limit, what it costs, and to judge its answers later. */
@Entity()
export class FarmAiQuestion {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: "datetime" })
  askedAt: Date;

  @Column({ type: "varchar" })
  question: string;

  /** Null when it failed */
  @Column({ type: "varchar", nullable: true })
  answer: string | null;

  @Column({ type: "varchar" })
  model: string;

  /** All input, cached or not */
  @Column({ type: "integer", default: 0 })
  inputTokens: number;

  /** The part of the input read from the cache, which costs far less */
  @Column({ type: "integer", default: 0 })
  cachedTokens: number;

  @Column({ type: "integer", default: 0 })
  outputTokens: number;
}
