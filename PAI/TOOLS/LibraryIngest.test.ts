import { describe, expect, test } from 'bun:test'
import { cleanMeta } from './LibraryIngest'

// Real filenames from the 2026-10-03 catalog audit (61 entries re-derived).
const m = (name: string) => cleanMeta(`/mnt/user/books/${name}`)

describe('cleanMeta', () => {
  test('"&" author lists are not capped at four words total', () => {
    expect(m('Bruce Weinstein & Mark Scarbrough - Cooking for Two (v5.0).epub'))
      .toEqual({ author: 'Bruce Weinstein & Mark Scarbrough', title: 'Cooking for Two' })
    expect(m('C Zhai & S Massung - Text Data Management and Analysis.pdf').author).toBe('C Zhai & S Massung')
  })
  test('"et al" authors', () => {
    expect(m('Philip A. Masters et al. - IM Essentials Text.pdf'))
      .toEqual({ author: 'Philip A. Masters et al.', title: 'IM Essentials Text' })
  })
  test('a one-word subtitle loses the author slot to a full name', () => {
    expect(m('Wendell Berry - What Are People For - Essays.epub'))
      .toEqual({ author: 'Wendell Berry', title: 'What Are People For - Essays' })
    expect(m('Timothy Zahn - Star Wars - Scoundrels.epub').author).toBe('Timothy Zahn')
  })
  test('a trailing "by Name" outranks a name-shaped first segment', () => {
    expect(m('Domain-Driven Design - Tackling Complexity in the Heart of Software by Eric Evans.pdf'))
      .toEqual({ author: 'Eric Evans', title: 'Domain-Driven Design - Tackling Complexity in the Heart of Software' })
    expect(m('Stand by Me.epub').author).toBe('')
  })
  test('"and" between capitalized phrases is a title, not two authors', () => {
    expect(m('Nmap 6 - Network Exploration and Security Auditing.pdf').author).toBe('')
    expect(m('Andre Perez - IP, Ethernet and MPLS Networks.pdf').author).toBe('Andre Perez')
  })
  test('publisher, format and release tags are stripped', () => {
    expect(m('Margin of Safety- Risk-Averse Value Investing Strategies for the Thoughtful Investor - Seth A. Klarman (Harper Collins, 1991).pdf').author).toBe('Seth A. Klarman')
    expect(m('The Free City - Marius Pitigoi (EPUB).epub')).toEqual({ author: 'Marius Pitigoi', title: 'The Free City' })
    expect(m('Django Web Development with Python - Samuel Dauzon (Packt).pdf').author).toBe('Samuel Dauzon')
  })
  test('hyphens are word joins only in whole-slug names', () => {
    expect(m('python-recipes-handbook.pdf').title).toBe('python recipes handbook')
    expect(m('The Network Security Test Lab - A Step-by-Step Guide.pdf').title).toContain('Step-by-Step')
  })
})
