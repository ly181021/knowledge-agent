import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import CitationList from '../CitationList.vue'

const citationPart = {
  type: 'citations',
  value: ['产品手册', '售后制度', '常见问题'].map((content, index) => ({
    chunkId: String(index), rank: index, content,
  })),
}

describe('引用来源编号', () => {
  it('单独引用第二条时，正文和来源列表都显示 2', () => {
    const wrapper = mount(CitationList, { props: { data: [citationPart], content: '电机保修 5 年[2]。' } })
    expect(wrapper.findAll('.citation-item')).toHaveLength(1)
    expect(wrapper.get('.badge').text()).toBe('2')
    expect(wrapper.get('.content').text()).toBe('售后制度')
  })

  it('流式更新和历史回看沿用原序号，无有效角标时展示全部', async () => {
    const wrapper = mount(CitationList, { props: { data: citationPart, content: '' } })
    const getCitationNumbers = () => wrapper.findAll('.badge').map(badge => badge.text())
    expect(getCitationNumbers()).toEqual(['1', '2', '3'])
    await wrapper.setProps({ content: '[引用2]' })
    expect(getCitationNumbers()).toEqual(['2'])
    await wrapper.setProps({ content: '[1][3][3]' })
    expect(getCitationNumbers()).toEqual(['1', '3'])
    await wrapper.setProps({ content: '[9]' })
    expect(getCitationNumbers()).toEqual(['1', '2', '3'])
  })
})
